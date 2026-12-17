import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Operation, RepoInfo, Seen, SeenFile } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { sameWork, workMark } from './marks';
import { readDiff, readFiles, readSeen } from './read';
import { git, GitError, LOCK_MESSAGE } from './run';
import type { Context } from './write';

export const invalid = (message: string): never => { throw new GitError('invalid', message); };

const exists = (path: string) => stat(path).then(() => true, () => false);

// L'output di git è già stato mostrato: qui si dice solo cosa è successo e cosa fare.
function explain(error: unknown, failed: string): never {
  if (!(error instanceof GitError)) throw error;
  const messages: Partial<Record<GitError['code'], string>> = {
    locked: 'Un altro processo git sta usando il repository: attendi che finisca e riprova',
    auth: 'La firma del commit non è riuscita: controlla la configurazione di GPG e riprova',
    failed,
  };
  const message = messages[error.code];
  if (message === undefined) throw error;
  throw new GitError(error.code, message, error.stderr);
}

/** Con così pochi percorsi conviene chiedere a git solo quelli: sulla riga di comando ci stanno ovunque. */
const FEW_PATHS = 40;

/** Prima di mettere in stage: conta il file nella cartella. */
async function changedWork({ path }: RepoInfo, seen: readonly SeenFile[]): Promise<SeenFile[]> {
  // Un conflitto comparso nel frattempo si risolverebbe senza che l'utente lo abbia visto.
  const conflicts = new Set(unmergedNames(await git(path, ['ls-files', '-u', '-z'])));
  const same = async (file: SeenFile) => {
    if (conflicts.has(file.path)) return false;
    if (file.digest !== undefined) return sameDiff(path, false, file);
    return await sameWork(path, file.path, file.mark!.split(' ')[0]!) && (file.old === undefined || await workMark(path, file.old) === '-');
  };
  const changed = [];
  for (const file of seen) if (!await same(file)) changed.push(file);
  return changed;
}

/** Prima di togliere dallo stage: conta solo ciò che è in stage. Lo stesso percorso può avere anche una riga come file nuovo. */
async function changedIndex({ path }: RepoInfo, seen: readonly SeenFile[]): Promise<SeenFile[]> {
  const entry = (mark = '') => mark.split(' ')[1];
  const marked = seen.filter((f) => f.digest === undefined);
  const names = marked.flatMap((f) => [f.path, ...(f.old === undefined ? [] : [f.old])]);
  const files = marked.length ? (await readFiles(path, names.length <= FEW_PATHS ? names : [])).files : [];
  const now = new Map(files.filter((f) => f.index !== '.' && f.index !== '?').map((f) => [f.path, entry(f.mark)]));
  const changed = [];
  for (const file of seen) if (file.digest === undefined ? !now.has(file.path) || now.get(file.path) !== entry(file.mark) : !await sameDiff(path, true, file)) changed.push(file);
  return changed;
}

const sameDiff = (path: string, staged: boolean, { path: file, old, digest }: SeenFile): Promise<boolean> =>
  readDiff(path, { staged }, old === undefined ? { path: file } : { path: file, old }).then((view) => view.digest === digest, () => false);

const CHANGED = (files: readonly string[]) => (files.length === 1 ? 'È cambiato dopo che l\'hai visto: controllalo e riprova' : 'Sono cambiati dopo che li hai visti: controllali e riprova');
const pathsOf = (files: readonly SeenFile[]) => files.flatMap((f) => [f.path, ...(f.old === undefined ? [] : [f.old])]);
const changedError = (files: readonly SeenFile[]) => { const names = files.map((f) => f.path); return Object.assign(new GitError('stale', CHANGED(names)), { files: names }); };

/** Per quanto si riprova a rimettere in stage ciò che c'era, se un altro programma sta usando l'indice. In millisecondi. */
const PUT_BACK_MS = 2_000;
const PUT_BACK_EVERY_MS = 100;

/** Ciò che non si riesce a rimettere com'era va detto: in stage c'è un testo che l'utente non ha visto, e finirebbe nel commit. */
async function putBack(path: string, lines: readonly string[], moved: readonly SeenFile[]): Promise<void> {
  const until = performance.now() + PUT_BACK_MS;
  for (;;) {
    try { await git(path, ['update-index', '-z', '--index-info'], { mode: 'write', input: `${lines.join('\0')}\0` }); return; } catch (error) {
      if (!(error instanceof GitError)) throw error;
      if (error.code === 'locked' && performance.now() < until) { await new Promise((ok) => setTimeout(ok, PUT_BACK_EVERY_MS)); continue; }
      const files = moved.map((f) => f.path);
      const what = files.length === 1 ? 'il file è cambiato mentre ci entrava, e non si è riusciti a rimetterlo com\'era. Controllalo' : 'i file sono cambiati mentre ci entravano, e non si è riusciti a rimetterli com\'erano. Controllali';
      throw Object.assign(new GitError('stale', `In stage c'è un testo che non hai visto: ${what} prima del commit`, error.stderr), { files, uncertain: true });
    }
  }
}

/**
 * Mette in stage solo il contenuto controllato: un file che cambia mentre git lo aggiunge torna, in stage, com'era prima.
 * Restituisce quelli rimasti fuori per questo.
 */
async function addChecked(path: string, files: readonly SeenFile[], marks: ReadonlyMap<string, string>, add: () => Promise<void>): Promise<SeenFile[]> {
  if (!files.length) { await add(); return []; }
  const names = new Set(pathsOf(files));
  const entries = (await git(path, ['ls-files', '-s', '-z'])).split('\0').filter((line) => names.has(line.slice(line.indexOf('\t') + 1)));
  await add();
  const moved = [];
  for (const file of files) if (!await sameWork(path, file.path, marks.get(file.path)!)) moved.push(file);
  if (!moved.length) return moved;
  const back = new Set(pathsOf(moved));
  const none = '0'.repeat((await git(path, ['hash-object', '--stdin'], { input: '' })).trim().length);
  const lines = [...[...back].map((name) => `0 ${none}\t${name}`), ...entries.filter((line) => back.has(line.slice(line.indexOf('\t') + 1)))];
  await putBack(path, lines, moved);
  return moved;
}

export async function pathspecOperation(ctx: Context, op: Extract<Operation, { op: 'stage' | 'unstage' }>): Promise<string> {
  const { path: root } = ctx.repo;
  const staging = op.op === 'stage';
  const args = staging ? ['add', '-A'] : ['reset', '-q'];
  const seen = op.seen ?? [];
  // Prima del controllo: ciò che cambia da qui in poi si riconosce.
  const marks = new Map(staging ? await Promise.all(seen.map(async (f) => [f.path, await workMark(root, f.path)] as const)) : []);
  const refused = await (staging ? changedWork : changedIndex)(ctx.repo, seen);
  const skipped = new Set(pathsOf(refused));
  const paths = op.paths.filter((path) => !skipped.has(path));
  if (refused.length && paths.length === 0) throw changedError(refused);
  const input = `${paths.join('\0')}\0`;
  const run = async (extra: string[], onOutput?: (text: string) => void) => {
    await git(root, ['--literal-pathspecs', ...args, ...extra, '--pathspec-from-file=-', '--pathspec-file-nul'], { mode: 'write', input, signal: ctx.signal, onOutput });
  };
  if (!staging) {
    // Niente percorsi sulla riga di comando: i limiti degli argomenti (circa 32 000 caratteri su Windows) si superano con poche centinaia di file.
    const names = unmergedNames(await git(root, ['ls-files', '-u', '-z']))
      .filter((name) => paths.some((p) => p === '.' || name === p || name.startsWith(`${p}/`)));
    if (names.length) return invalid(`Il file è in conflitto (${names.join(', ')}): toglierlo dallo stage perderebbe il conflitto. Risolvilo e mettilo in stage, oppure annulla il merge`);
  }
  try {
    if (staging) {
      // git add aggiunge i file validi prima di accorgersi di un percorso ignorato: la prova a vuoto evita un risultato a metà.
      try { await run(['--dry-run']); } catch (error) {
        if (error instanceof GitError && error.stderr) ctx.onOutput(error.stderr);
        throw error;
      }
      refused.push(...await addChecked(root, seen.filter((f) => !skipped.has(f.path)), marks, () => run([], ctx.onOutput)));
    } else await run([], ctx.onOutput);
  } catch (error) {
    explain(error, staging ? 'Impossibile mettere in stage: controlla il percorso e leggi l\'output di git' : 'Impossibile togliere dallo stage: leggi l\'output di git');
  }
  const n = op.seen ? seen.length - refused.length : paths.length;
  if (refused.length && n === 0) throw changedError(refused);
  const done = staging ? (n === 1 ? 'File messo in stage' : `${n} file messi in stage`) : (n === 1 ? 'File tolto dallo stage' : `${n} file tolti dallo stage`);
  if (!refused.length) return done;
  const names = refused.map((f) => f.path);
  ctx.caution?.(names);
  return `${done}, ${names.length} no. ${CHANGED(names)}`;
}

interface Range { start: number; count: number; explicit: boolean }

interface HunkHeader { old: Range; next: Range; rest: string }

function parseHunkHeader(header: string): HunkHeader | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/s.exec(header);
  if (!m) return null;
  const range = (start: string, count: string | undefined): Range => ({ start: Number(start), count: count === undefined ? 1 : Number(count), explicit: count !== undefined });
  return { old: range(m[1]!, m[2]), next: range(m[3]!, m[4]), rest: m[5]! };
}

// Con un conteggio zero la posizione indica la riga prima del punto d'inserimento.
const firstLine = (r: Range) => (r.count === 0 ? r.start + 1 : r.start);
const startFor = (line: number, count: number) => (count === 0 ? line - 1 : line);
const show = (start: number, r: Range) => `${start}${r.explicit ? `,${r.count}` : ''}`;

/**
 * Un blocco applicato da solo non vede gli altri: git cerca il punto d'applicazione dal numero di riga dell'intestazione,
 * che tiene conto dei blocchi precedenti. In stage conta l'index (lato vecchio), fuori dallo stage l'index è il lato nuovo.
 */
function rewriteHeader(header: string, staged: boolean): string {
  const h = parseHunkHeader(header);
  if (!h) return invalid('Un blocco ha un\'intestazione che non si può leggere: usa il file intero');
  if (staged) {
    const line = firstLine(h.next);
    return `@@ -${show(startFor(line, h.old.count), h.old)} +${show(h.next.start, h.next)} @@${h.rest}`;
  }
  const line = firstLine(h.old);
  return `@@ -${show(h.old.start, h.old)} +${show(startFor(line, h.next.count), h.next)} @@${h.rest}`;
}

export async function hunkOperation(ctx: Context, op: Extract<Operation, { op: 'hunk' }>): Promise<string> {
  const view = await readDiff(ctx.repo.path, { staged: op.staged }, { path: op.path });
  if (view.digest !== op.digest) throw new GitError('stale', 'Il file è cambiato nel frattempo: ricarica le differenze e riprova');
  if (!view.hunkable) {
    return invalid('Questo file non si può gestire a blocchi (binario, non UTF-8, collegamento simbolico o in conflitto): usa il file intero');
  }
  const chosen = view.hunks[op.hunk];
  if (!chosen) return invalid('Il blocco indicato non esiste: ricarica le differenze');
  if (!op.staged) {
    const untracked = await git(ctx.repo.path, ['ls-files', '-z', '--others', '--exclude-standard', '--', op.path]);
    // Un file non tracciato ha un solo blocco che copre tutto: lo si aggiunge con git add, che applica filtri e conversioni di fine riga.
    if (untracked.split('\0').includes(op.path)) {
      await pathspecOperation(ctx, { op: 'stage', paths: [op.path] });
      return 'Blocco messo in stage';
    }
  }
  // Il cambio di modo appartiene al file, non al blocco: non deve seguirlo nello stage.
  const header = view.header.split('\n').filter((l) => !/^(?:old|new) mode /.test(l)).join('\n');
  const patch = `${header}\n${rewriteHeader(chosen.header, op.staged)}\n${chosen.lines.join('\n')}\n`;
  try {
    await git(ctx.repo.path, ['apply', '--cached', ...(op.staged ? ['--reverse'] : []), '--whitespace=nowarn', '-'], {
      mode: 'write', input: patch, signal: ctx.signal, onOutput: ctx.onOutput,
    });
  } catch (error) {
    explain(error, 'Il blocco non si può applicare: ricarica le differenze e riprova');
  }
  return op.staged ? 'Blocco tolto dallo stage' : 'Blocco messo in stage';
}

export async function headOf(path: string): Promise<string | null> {
  try { return (await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim(); } catch { return null; }
}

export function unmergedNames(output: string): string[] {
  // ls-files -u: "modo hash fase<TAB>percorso", separati da NUL
  return [...new Set(output.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)))];
}

/** Il messaggio di blocco potrebbe venire da un hook: conta solo se il file di blocco c'è davvero. */
export async function lockFailure(stderr: string): Promise<GitError | null> {
  const lock = LOCK_MESSAGE.exec(stderr)?.[1];
  return lock && await exists(lock) ? new GitError('locked', 'Un altro processo git sta usando il repository: attendi che finisca e riprova', stderr) : null;
}

/** Solo ciò che git scrive di suo: l'output di un hook può contenere qualunque frase, quindi non decide nulla. */
async function commitFailure(repo: RepoInfo, stderr: string): Promise<GitError> {
  const locked = await lockFailure(stderr);
  if (locked) return locked;
  let signing = false;
  try { signing = (await git(repo.path, ['config', '--type=bool', '--get', 'commit.gpgsign'])).trim() === 'true'; } catch { /* non impostato */ }
  const failedToSign = /^fatal: failed to write commit object/m.test(stderr) && /^error: .*(?:sign|key|agent)/im.test(stderr);
  const noSshKey = /^fatal: either user\.signingkey or gpg\.ssh\.defaultKeyCommand needs to be configured/m.test(stderr);
  if (signing && (failedToSign || noSshKey)) {
    return new GitError('auth', 'La firma del commit non è riuscita: controlla la chiave di firma (GPG o SSH) e riprova', stderr);
  }
  return new GitError('failed', 'Il commit non è riuscito: leggi l\'output di git (un hook potrebbe averlo rifiutato)', stderr);
}

/** Hash abbreviato per i messaggi; se git non risponde resta quello intero. */
export async function shortHash(path: string, sha: string): Promise<string> {
  try { return (await git(path, ['rev-parse', '--short', sha])).trim(); } catch { return sha; }
}

export const words = (output: string) => output.trim().split(/\s+/).filter(Boolean);
export const lines = (output: string) => output.split('\n').filter(Boolean);

const MAX_SEARCH = 20;

/** Tra HEAD e i suoi antenati in prima linea (fino al HEAD di prima) il commit con i genitori attesi: può stare sotto HEAD. */
async function findCandidate(repo: RepoInfo, before: string | null, expectedParents: string[]): Promise<string | null> {
  try {
    const out = await git(repo.path, ['rev-list', '--first-parent', '--parents', `-n${MAX_SEARCH}`, 'HEAD']);
    for (const line of out.split('\n').filter(Boolean)) {
      const [sha, ...parents] = words(line);
      if (sha === before) return null;
      if (sha && parents.length === expectedParents.length && parents.every((p, i) => p === expectedParents[i])) return sha;
    }
  } catch { /* nessun candidato */ }
  return null;
}

async function leftStaged(repo: RepoInfo): Promise<boolean> {
  return (await git(repo.path, ['diff', '--cached', '--name-only', '--ignore-submodules=none', '-z', 'HEAD'])) !== '';
}

/**
 * Git non ha dato esito positivo ma HEAD si è mosso. Si dice solo ciò che si è verificato:
 * cosa è rimasto in stage e se un commit con i genitori attesi esiste.
 */
async function settleMovedHead(repo: RepoInfo, before: string | null, expectedParents: string[], message: string, stderr: string): Promise<string> {
  const unclear = () => new GitError('stale', 'Il branch è cambiato nel frattempo: controlla gli ultimi commit prima di riprovare', stderr);
  let staged: boolean;
  try { staged = await leftStaged(repo); } catch { throw unclear(); }
  if (staged) {
    throw new GitError('stale', 'Nel frattempo il branch è cambiato e ci sono ancora modifiche in stage: controlla gli ultimi commit prima di riprovare.', stderr);
  }
  const candidate = await findCandidate(repo, before, expectedParents);
  if (candidate === null) throw unclear();
  const short = await shortHash(repo.path, candidate);
  let same: boolean;
  try {
    const wanted = await git(repo.path, ['stripspace'], { input: message });
    const actual = await git(repo.path, ['log', '-1', '--format=%B', '--encoding=UTF-8', candidate]);
    same = actual.trimEnd() === wanted.trimEnd();
  } catch {
    return `${short}, ma non è stato possibile controllare il messaggio: verificalo`;
  }
  return same
    ? `${short} (un hook finale è stato interrotto o è fallito: controlla l'output)`
    : `${short}, ma il messaggio non è quello che hai scritto: un hook o un altro programma potrebbe averlo cambiato, controllalo`;
}

/** Si registra solo ciò che l'utente aveva davanti: nello stesso indice e sullo stesso branch possono lavorare anche altri programmi. */
async function requireUnchanged(repo: RepoInfo, seen: Seen): Promise<void> {
  const now = await readSeen(repo.path);
  const stale = (what: string) => new GitError('stale', `${what} nel frattempo: non è stato registrato nulla. Ricontrolla e riprova`);
  if (now.branch !== seen.branch) throw stale(`Il branch attivo è cambiato${now.branch === null ? '' : ` (adesso è ${now.branch})`}`);
  if (now.head !== seen.head) throw stale('L\'ultimo commit è cambiato');
  if (now.pending !== seen.pending) throw stale(now.pending ? `È cominciato un ${now.pending}` : `Il ${seen.pending} in sospeso si è concluso`);
  if (now.staged !== seen.staged) throw stale('Ciò che è in stage è cambiato');
}

/**
 * Hook come lint-staged mettono da parte le modifiche non in stage e alla fine le rimettono. Se un'interruzione non gliene ha dato modo
 * l'utente deve saperlo subito, finché si ritrovano.
 */
export async function keepingWork<T>(repo: RepoInfo, work: () => Promise<T>): Promise<T> {
  const unstaged = async () => new Map((await readFiles(repo.path)).files.filter((f) => f.worktree !== '.').map((f) => [f.path, f.mark!.split(' ')[0]!]));
  const before = await unstaged().catch(() => new Map<string, string>());
  try { return await work(); } catch (error) {
    if (!(error instanceof GitError) || error.code !== 'cancelled' || !before.size) throw error;
    const after = await unstaged().catch(() => before);
    const lost: string[] = [];
    // Un file uguale a prima c'è ancora, anche se adesso è in stage.
    for (const [file, mark] of before) if (!after.has(file) && !await sameWork(repo.path, file, mark)) lost.push(file);
    if (!lost.length) throw error;
    const what = lost.length === 1 ? 'una modifica non in stage non è più nella cartella: forse un hook l\'aveva messa da parte. Cercala'
      : `${lost.length} modifiche non in stage non sono più nella cartella: forse un hook le aveva messe da parte. Cercale`;
    throw Object.assign(new GitError('cancelled', `${error.message}. Attenzione, ${what} con git stash list prima di fare altro`, error.stderr, error.stdout), { files: lost, uncertain: error.uncertain });
  }
}

/** Percorsi cambiati tra un commit (null: nessuno) e l'indice, o un altro commit. */
async function changedPaths(path: string, from: string | null, to: string | null): Promise<string[]> {
  const base = from ?? (await git(path, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
  return (await git(path, ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', ...(to === null ? ['--cached', base] : [base, to]), '--'])).split('\0').filter(Boolean);
}

/** File che il commit contiene ma che non erano in stage quando l'utente lo ha chiesto: li ha aggiunti un hook. */
async function addedByHook(repo: RepoInfo, parent: string | null, chosen: readonly string[]): Promise<string[]> {
  const head = await headOf(repo.path);
  const known = new Set(chosen);
  return head === null ? [] : (await changedPaths(repo.path, parent, head)).filter((file) => !known.has(file));
}

export async function commitOperation(ctx: Context, op: Extract<Operation, { op: 'commit' }>): Promise<string> {
  const { repo } = ctx;
  if (op.seen) await requireUnchanged(repo, op.seen);
  const merging = await exists(join((await repoPaths(repo.path)).gitDir, 'MERGE_HEAD'));
  const conflicted = unmergedNames(await git(repo.path, ['ls-files', '-u', '-z']));
  if (conflicted.length) return invalid(`Ci sono file in conflitto (${conflicted.join(', ')}): risolvili e mettili in stage prima del commit`);
  const before = await headOf(repo.path);
  let expectedParents: string[] = before === null ? [] : [before];
  if (op.amend) {
    if (before === null) return invalid('Non c\'è ancora nessun commit da correggere');
    if (merging) return invalid('Durante un merge non si può correggere l\'ultimo commit: concludi prima il merge');
    expectedParents = words(await git(repo.path, ['rev-list', '--parents', '-n1', before])).slice(1);
  } else if (merging) {
    const heads = await readFile(join((await repoPaths(repo.path)).gitDir, 'MERGE_HEAD'), 'utf8').catch(() => '');
    expectedParents = [...expectedParents, ...words(heads)];
  } else {
    // Concludere un merge è lecito anche senza differenze; altrimenti serve almeno una modifica in stage.
    const staged = await git(repo.path, ['diff', '--cached', '--name-only', '--ignore-submodules=none', '-z']);
    if (staged === '') return invalid('Non c\'è nulla in stage');
  }
  try {
    for (const name of op.amend ? ['GIT_COMMITTER_IDENT'] : ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) await git(repo.path, ['var', name]);
  } catch {
    return invalid('Git non sa chi sei: imposta user.name e user.email (git config --global user.name "Nome" e git config --global user.email "indirizzo"), poi riprova');
  }
  const parent = expectedParents[0] ?? null;
  const chosen = await changedPaths(repo.path, parent, null);
  let outcome: string | null = null;
  try {
    await git(repo.path, ['commit', ...(op.amend ? ['--amend'] : []), '--cleanup=whitespace', '-F', '-'], {
      mode: 'write', long: true, input: op.message, signal: ctx.signal, onOutput: ctx.onOutput,
    });
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    // Il commit può esistere già (un hook finale interrotto o fallito): conta ciò che c'è, non ciò che ha detto git.
    const after = await headOf(repo.path);
    if (after === null || after === before) {
      throw error.code === 'cancelled' ? error : await commitFailure(repo, error.stderr);
    }
    outcome = await settleMovedHead(repo, before, expectedParents, op.message, error.stderr);
    ctx.caution?.();
  }
  const label = op.amend ? 'Commit corretto' : 'Commit creato';
  if (outcome !== null) return `${label}: ${outcome}`;
  let short = '';
  let extra: string[] = [];
  try {
    short = (await git(repo.path, ['rev-parse', '--short', 'HEAD'])).trim();
    extra = await addedByHook(repo, parent, chosen);
  } catch { /* il commit è comunque riuscito */ }
  const text = `${label}${short ? `: ${short}` : ''}`;
  if (!extra.length) return text;
  ctx.caution?.(extra);
  return `${text}. Contiene anche ${extra.length} file che non avevi scelto: li ha aggiunti un hook`;
}
