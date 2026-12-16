import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import type { Operation, RepoInfo, Workspace } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { HEADS, integrationRef, isProtected, REMOTES, sentUpstream, shortName, type RefRow } from './branches';
import { pendingOperation, readDiff, readRefs } from './read';
import { git, GitError, LOCK_MESSAGE } from './run';

export interface Context {
  repo: RepoInfo;
  ws: Workspace;
  signal: AbortSignal;
  onOutput(text: string): void;
}

const invalid = (message: string): never => { throw new GitError('invalid', message); };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Percorso relativo alla radice del repository: niente byte nulli, percorsi assoluti o componenti "..". */
export function insideRepo(path: string): boolean {
  if (path.includes('\0') || isAbsolute(path) || path.startsWith('/')) return false;
  if (process.platform === 'win32' && /^[a-zA-Z]:/.test(path)) return false;
  return !path.split(/[\\/]/).includes('..');
}

/** Forma canonica di un percorso del repository: "/" come separatore, senza "./", "//" o "/" finale; "." indica tutto. */
function canonical(path: string): string | null {
  if (!insideRepo(path)) return null;
  const slashed = process.platform === 'win32' ? path.replace(/\\/g, '/') : path;
  return posix.normalize(slashed).replace(/\/+$/, '') || '.';
}

function exact(value: Record<string, unknown>, keys: string[]): void {
  const extra = Object.keys(value).filter((k) => !keys.includes(k));
  if (extra.length) invalid(`Campo non previsto nell'operazione: ${extra.join(', ')}`);
}

function text(value: Record<string, unknown>, name: string): string {
  const found = value[name];
  return typeof found === 'string' && found !== '' && !found.includes('\0') ? found : invalid(`Il campo "${name}" dell'operazione non è valido`);
}

/** Controlla con rigore la forma di un'operazione ricevuta dal browser. */
export function parseOperation(value: unknown): Operation {
  if (!isRecord(value)) return invalid('Operazione mancante o non valida');
  switch (value.op) {
    case 'stage':
    case 'unstage': {
      exact(value, ['op', 'paths']);
      const paths = value.paths;
      if (!Array.isArray(paths) || paths.length === 0) return invalid('Indica almeno un file');
      const normalized: string[] = [];
      for (const path of paths) {
        const clean = typeof path === 'string' && path !== '' ? canonical(path) : null;
        if (clean === null) return invalid('Un percorso non è valido: deve essere interno al repository');
        normalized.push(clean);
      }
      return { op: value.op, paths: normalized };
    }
    case 'hunk': {
      exact(value, ['op', 'path', 'staged', 'hunk', 'digest']);
      const path = canonical(text(value, 'path'));
      if (path === null || path === '.') return invalid('Il percorso non è valido: deve indicare un file interno al repository');
      if (typeof value.staged !== 'boolean') return invalid('Il campo "staged" deve essere vero o falso');
      if (typeof value.hunk !== 'number' || !Number.isInteger(value.hunk) || value.hunk < 0) return invalid('Il numero del blocco non è valido');
      return { op: 'hunk', path, staged: value.staged, hunk: value.hunk, digest: text(value, 'digest') };
    }
    case 'commit': {
      exact(value, ['op', 'message', 'amend']);
      if (typeof value.amend !== 'boolean') return invalid('Il campo "amend" deve essere vero o falso');
      if (typeof value.message !== 'string' || value.message.trim() === '' || value.message.includes('\0')) return invalid('Scrivi il messaggio del commit');
      return { op: 'commit', message: value.message, amend: value.amend };
    }
    case 'fetch':
    case 'pull':
    case 'mergetool':
      exact(value, ['op']);
      return { op: value.op };
    case 'push':
      exact(value, ['op', 'ref', 'sha']);
      return { op: 'push', ref: text(value, 'ref'), sha: text(value, 'sha') };
    case 'forcePush':
      exact(value, ['op', 'ref', 'sha', 'remoteSha']);
      return { op: 'forcePush', ref: text(value, 'ref'), sha: text(value, 'sha'), remoteSha: text(value, 'remoteSha') };
    case 'createBranch':
      exact(value, ['op', 'name', 'from']);
      return { op: 'createBranch', name: text(value, 'name'), from: text(value, 'from') };
    case 'switch':
      exact(value, ['op', 'ref']);
      return { op: 'switch', ref: text(value, 'ref') };
    default:
      return invalid('Operazione sconosciuta');
  }
}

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

async function pathspecOperation(ctx: Context, op: Extract<Operation, { op: 'stage' | 'unstage' }>): Promise<string> {
  const staging = op.op === 'stage';
  const args = staging ? ['add', '-A'] : ['reset', '-q'];
  const input = `${op.paths.join('\0')}\0`;
  const run = (extra: string[], onOutput?: (text: string) => void) =>
    git(ctx.repo.path, ['--literal-pathspecs', ...args, ...extra, '--pathspec-from-file=-', '--pathspec-file-nul'], { mode: 'write', input, signal: ctx.signal, onOutput });
  if (!staging) {
    // Niente percorsi sulla riga di comando: i limiti degli argomenti (circa 32 000 caratteri su Windows) si superano con poche centinaia di file.
    const names = unmergedNames(await git(ctx.repo.path, ['ls-files', '-u', '-z']))
      .filter((name) => op.paths.some((p) => p === '.' || name === p || name.startsWith(`${p}/`)));
    if (names.length) return invalid(`Il file è in conflitto (${names.join(', ')}): toglierlo dallo stage perderebbe il conflitto. Risolvilo e mettilo in stage, oppure annulla il merge`);
  }
  try {
    if (staging) {
      // git add aggiunge i file validi prima di accorgersi di un percorso ignorato: la prova a vuoto evita un risultato a metà.
      try { await run(['--dry-run']); } catch (error) {
        if (error instanceof GitError && error.stderr) ctx.onOutput(error.stderr);
        throw error;
      }
    }
    await run([], ctx.onOutput);
  } catch (error) {
    explain(error, staging ? 'Impossibile mettere in stage: controlla il percorso e leggi l\'output di git' : 'Impossibile togliere dallo stage: leggi l\'output di git');
  }
  const n = op.paths.length;
  return staging ? (n === 1 ? 'File messo in stage' : `${n} file messi in stage`) : (n === 1 ? 'File tolto dallo stage' : `${n} file tolti dallo stage`);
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

async function hunkOperation(ctx: Context, op: Extract<Operation, { op: 'hunk' }>): Promise<string> {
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

async function headOf(path: string): Promise<string | null> {
  try { return (await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim(); } catch { return null; }
}

function unmergedNames(output: string): string[] {
  // ls-files -u: "modo hash fase<TAB>percorso", separati da NUL
  return [...new Set(output.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\t') + 1)))];
}

/** Il messaggio di blocco potrebbe venire da un hook: conta solo se il file di blocco c'è davvero. */
async function lockFailure(stderr: string): Promise<GitError | null> {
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
  return new GitError('failed', 'Il commit non è riuscito: leggi l\'output di git qui sopra (un hook potrebbe averlo rifiutato)', stderr);
}

/** Hash abbreviato per i messaggi; se git non risponde resta quello intero. */
async function shortHash(path: string, sha: string): Promise<string> {
  try { return (await git(path, ['rev-parse', '--short', sha])).trim(); } catch { return sha; }
}

const words = (output: string) => output.trim().split(/\s+/).filter(Boolean);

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

async function commitOperation(ctx: Context, op: Extract<Operation, { op: 'commit' }>): Promise<string> {
  const { repo } = ctx;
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
  let outcome: string | null = null;
  try {
    await git(repo.path, ['commit', ...(op.amend ? ['--amend'] : []), '--cleanup=whitespace', '-F', '-'], {
      mode: 'write', input: op.message, signal: ctx.signal, onOutput: ctx.onOutput,
    });
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    // Il commit può esistere già (un hook finale interrotto o fallito): conta ciò che c'è, non ciò che ha detto git.
    const after = await headOf(repo.path);
    if (after === null || after === before) {
      throw error.code === 'cancelled' ? error : await commitFailure(repo, error.stderr);
    }
    outcome = await settleMovedHead(repo, before, expectedParents, op.message, error.stderr);
  }
  const label = op.amend ? 'Commit corretto' : 'Commit creato';
  if (outcome !== null) return `${label}: ${outcome}`;
  let short = '';
  try { short = (await git(repo.path, ['rev-parse', '--short', 'HEAD'])).trim(); } catch { /* il commit è comunque riuscito */ }
  return `${label}${short ? `: ${short}` : ''}`;
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const lines = (output: string) => output.split('\n').filter(Boolean);

const remoteNames = async (path: string) => lines(await git(path, ['remote']));

/** Riferimento del branch corrente, anche senza commit; null con HEAD staccato. */
async function currentRef(path: string): Promise<string | null> {
  try { return (await git(path, ['symbolic-ref', '--quiet', 'HEAD'])).trim(); } catch { return null; }
}

async function shaOf(path: string, ref: string): Promise<string | null> {
  try { return (await git(path, ['show-ref', '--verify', '--hash', ref])).trim(); } catch { return null; }
}

async function configValues(path: string, key: string): Promise<string[]> {
  try { return lines(await git(path, ['config', '--get-all', key])); } catch { return []; }
}

/** Remoto e nome sul remoto del branch seguito, secondo git: il riferimento locale può avere un altro nome, e il remoto può contenere "/". */
async function trackingOf(path: string, row: RefRow): Promise<{ remote: string; branch: string } | null> {
  if (!row.upstream?.startsWith(REMOTES)) return null;
  const [remote, ref] = (await git(path, ['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)', row.ref])).trim().split('\0');
  return remote && ref?.startsWith(HEADS) ? { remote, branch: ref.slice(HEADS.length) } : null;
}

/** Nessuna operazione in sospeso e nessun file in conflitto. */
async function requireIdle(path: string): Promise<void> {
  const pending = await pendingOperation((await repoPaths(path)).gitDir);
  if (pending) invalid(`C'è un ${pending} in sospeso: concludilo o annullalo, poi riprova`);
  const conflicted = unmergedNames(await git(path, ['ls-files', '-u', '-z']));
  if (conflicted.length) invalid(`Ci sono file in conflitto (${conflicted.join(', ')}): risolvili, poi riprova`);
}

/**
 * Accesso rifiutato dal remoto. Git scrive per ultimo la propria riga d'errore: ciò che viene prima può essere di un hook o del server.
 */
function accessDenied(stderr: string): boolean {
  const all = lines(stderr).map((l) => l.trim());
  const end = all.findLastIndex((l) => /^(?:fatal|error): /.test(l));
  const own = all[end] ?? '';
  if (/^fatal: (?:Authentication failed for |could not read (?:Username|Password) for )/.test(own)) return true;
  if (/^fatal: unable to access .*The requested URL returned error: 40[13]/.test(own)) return true;
  return own === 'fatal: Could not read from remote repository.' && /Permission denied \(/.test(all[end - 1] ?? '');
}

const DENIED = 'il remoto ha rifiutato l\'accesso, controlla le credenziali o la chiave SSH';

async function fetchRemote(ctx: Context, remote: string): Promise<void> {
  const { path } = ctx.repo;
  const specs = await configValues(path, `remote.${remote}.fetch`);
  const target = (spec: string) => (spec.includes(':') ? spec.slice(spec.indexOf(':') + 1) : '');
  const tags = specs.filter((s) => target(s).startsWith('refs/tags/'));
  const ignored = specs.filter((s) => target(s) !== '' && !target(s).startsWith(REMOTES) && !target(s).startsWith('refs/tags/'));
  // --refmap vuoto: altrimenti git applica comunque le regole configurate, oltre a quelle indicate qui.
  const only = (list: string[]) => ['--refmap=', remote, ...list];
  const runs: string[][] = [];
  if (tags.length === 0 && ignored.length === 0) runs.push(['--prune', remote]);
  else {
    // --prune con una regola per i tag eliminerebbe quelli che esistono solo qui: i tag si scaricano a parte, senza.
    if (tags.length) runs.push(['--no-prune', ...only(tags)]);
    const rest = specs.filter((s) => !tags.includes(s) && !ignored.includes(s));
    const all = `+${HEADS}*:${REMOTES}${remote}/*`;
    const branches = ignored.length && !rest.includes(all) ? [...rest, all] : rest;
    if (branches.length) runs.push(['--prune', ...only(branches)]);
  }
  if (ignored.length) ctx.onOutput(`Regole di fetch di ${remote} ignorate, perché scriverebbero nei branch locali: ${ignored.join(', ')}\n`);
  try {
    for (const args of runs) await git(path, ['fetch', '--no-prune-tags', ...args], { mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput });
  } catch (error) {
    if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
    const locked = await lockFailure(error.stderr);
    if (locked) throw locked;
    throw accessDenied(error.stderr)
      ? new GitError('auth', `Fetch da ${remote} non riuscito: ${DENIED}`, error.stderr)
      : new GitError('failed', `Fetch da ${remote} non riuscito: leggi l'output di git`, error.stderr);
  }
}

async function fetchOperation(ctx: Context): Promise<string> {
  const remotes = await remoteNames(ctx.repo.path);
  if (remotes.length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto');
  const failed = new Map<string, GitError>();
  for (const remote of remotes) {
    try { await fetchRemote(ctx, remote); } catch (error) {
      if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
      failed.set(remote, error);
    }
  }
  if (failed.size === 0) return `Fetch completato da ${remotes.join(', ')}`;
  const errors = [...failed.values()];
  if (remotes.length === 1) throw errors[0]!;
  const done = remotes.filter((r) => !failed.has(r));
  const code = errors.every((e) => e.code === errors[0]!.code) ? errors[0]!.code : 'failed';
  throw new GitError(code, `Fetch non riuscito da ${[...failed.keys()].join(', ')}${done.length ? `; riuscito da ${done.join(', ')}` : ''}. Leggi l'output di git`);
}

/** HEAD, index e cartella di lavoro come li vede git; null se non si possono leggere. */
async function treeState(path: string): Promise<string | null> {
  try { return await git(path, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']); } catch { return null; }
}

const PARTIAL = 'Il branch corrente non è cambiato, ma alcuni file potrebbero essere già stati aggiornati: controlla le modifiche';

/** Perché git non ha spostato HEAD. Il testo di git vale come spiegazione solo se nulla è cambiato: più avanti possono scrivere anche gli hook. */
async function moveFailure(error: GitError, unchanged: boolean): Promise<GitError> {
  const { stderr } = error;
  if (error.code === 'cancelled') return new GitError('cancelled', unchanged ? 'Operazione annullata: nulla è cambiato' : `Operazione annullata. ${PARTIAL}`, stderr);
  const locked = await lockFailure(stderr);
  if (locked) return unchanged ? locked : new GitError('locked', `Un altro processo git sta usando il repository. ${PARTIAL}`, stderr);
  if (!unchanged) return new GitError('failed', `L'operazione non è riuscita: leggi l'output di git. ${PARTIAL}`, stderr);
  // "error: …:" seguito da un file per riga, rientrato con un tab.
  const files = [...stderr.matchAll(/^error: .*:\n((?:\t.*\n)+)/gm)].flatMap((m) => lines(m[1]!).map((l) => l.slice(1)));
  if (files.length) {
    return new GitError('dirty', `Questi file verrebbero sovrascritti: ${[...new Set(files)].join(', ')}. Mettili al sicuro (commit, stash o una copia), poi riprova`, stderr);
  }
  const elsewhere = /^fatal: '.*' is already (?:checked out|used by worktree) at '(.*)'$/m.exec(stderr)?.[1];
  if (elsewhere) return new GitError('invalid', `Il branch è già aperto in un altro worktree: ${elsewhere}`, stderr);
  return new GitError('failed', 'L\'operazione non è riuscita: leggi l\'output di git', stderr);
}

interface Move {
  args: string[];
  config?: [string, string][];
  arrived(): Promise<boolean>;
  /** Nome del branch che il comando crea. */
  creates?: string;
}

/** Esegue un comando che sposta HEAD. L'esito dipende da dov'è HEAD alla fine; restituisce la nota sull'hook finale, se è fallito. */
async function moveHead(ctx: Context, move: Move): Promise<string> {
  const { path } = ctx.repo;
  const before = await treeState(path);
  let failure: GitError | null = null;
  try { await git(path, move.args, { mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput, config: move.config }); } catch (error) {
    if (!(error instanceof GitError)) throw error;
    failure = error;
  }
  if (await move.arrived()) return failure ? ' (un hook finale è stato interrotto o è fallito: controlla l\'output)' : '';
  if (!failure) throw new GitError('failed', 'Git non ha segnalato errori ma il branch non è quello atteso: controlla lo stato del repository');
  const created = move.creates !== undefined && await shaOf(path, `${HEADS}${move.creates}`) !== null;
  const reason = await moveFailure(failure, !created && before !== null && before === await treeState(path));
  if (created) reason.message += `. Il branch "${move.creates}" è stato creato`;
  throw reason;
}

async function pullOperation(ctx: Context): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const branch = await currentRef(path);
  if (branch === null) return invalid('HEAD è staccato: passa a un branch prima di fare pull');
  if ((await remoteNames(path)).length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto');
  const row = (await readRefs(path)).find((r) => r.ref === branch);
  const tracked = row ? await trackingOf(path, row) : null;
  if (!row?.upstream || !tracked) return invalid('Il branch corrente non segue un branch remoto: non c\'è nulla da cui fare pull');
  const name = `${tracked.remote}/${tracked.branch}`;
  await fetchRemote(ctx, tracked.remote);
  // Lo scaricamento può durare: nel frattempo un altro programma può aver cambiato branch.
  if (await currentRef(path) !== branch) throw new GitError('stale', 'Il branch corrente è cambiato durante lo scaricamento: riprova');
  const tip = await shaOf(path, row.upstream);
  if (tip === null) return invalid(`${name} non esiste più sul remoto`);
  const [ahead = 0, behind = 0] = words(await git(path, ['rev-list', '--left-right', '--count', `${branch}...${tip}`])).map(Number);
  if (behind === 0) return `Il branch è già aggiornato rispetto a ${name}`;
  if (ahead > 0) throw new GitError('diverged', `Il branch e ${name} sono divergenti (${ahead} commit solo qui, ${behind} solo sul remoto): il pull fa solo avanzamenti diretti`);
  const note = await moveHead(ctx, {
    args: ['merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', tip],
    // Una strategia configurata (ours, per esempio) prevale su --ff-only e creerebbe un merge.
    config: [[`branch.${shortName(branch)}.mergeOptions`, ''], ['pull.twohead', 'ort']],
    arrived: async () => await headOf(path) === tip,
  });
  return `Avanzato di ${behind} commit da ${name}: ${await shortHash(path, tip)}${note}`;
}

interface PushTarget { remote: string; branch: string; /** Da impostare come branch seguito dopo l'invio. */ follow: boolean }

async function pushTarget(path: string, row: RefRow, tracked: { remote: string; branch: string } | null, integration: string | null): Promise<PushTarget> {
  const own = shortName(row.ref);
  if (sentUpstream(row, integration).sent && tracked && (tracked.branch === own || !isProtected(`${HEADS}${tracked.branch}`, integration))) {
    return { ...tracked, follow: false };
  }
  const remotes = await remoteNames(path);
  if (remotes.length === 0) throw new GitError('noRemote', 'Il repository non ha un remoto a cui inviare il branch');
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : null;
  if (remote === null) return invalid(`Ci sono più remoti (${remotes.join(', ')}) e nessuno si chiama origin: imposta il branch remoto da seguire, poi riprova`);
  return { remote, branch: own, follow: true };
}

/** Righe di --porcelain del nostro refspec, una per indirizzo. Gli hook scrivono sullo stesso output, ma git scrive i suoi blocchi "To" dopo di loro. */
function pushResults(stdout: string, refspec: string, urls: number): { flag: string; summary: string }[] {
  const all = stdout.split('\n');
  const starts = all.flatMap((l, i) => (l.startsWith('To ') ? [i] : [])).slice(-urls);
  return starts.flatMap((start, n) => {
    const line = all.slice(start + 1, starts[n + 1]).find((l) => l.slice(1).startsWith(`\t${refspec}\t`));
    return line === undefined ? [] : [{ flag: line[0]!, summary: line.slice(refspec.length + 3) }];
  });
}

/**
 * Come si è fermato git, secondo il suo registro: l'output non basta, perché un hook può scrivere qualunque cosa.
 * "reported": l'hook è passato e git ha scritto l'esito di ogni riferimento, quindi l'ultimo blocco "To" è suo.
 */
async function pushEnd(trace: string): Promise<'hook' | 'reported' | 'unknown'> {
  try {
    const events = lines(await readFile(trace, 'utf8')).map((l) => JSON.parse(l) as Record<string, unknown>);
    // Nello stesso file scrivono anche i git avviati dagli hook, con un altro sid.
    const own = events.filter((e) => e.sid === events[0]!.sid);
    const hooks = new Set(own.filter((e) => e.event === 'child_start' && e.hook_name === 'pre-push').map((e) => e.child_id));
    if (own.some((e) => e.event === 'child_exit' && hooks.has(e.child_id) && e.code !== 0)) return 'hook';
    return own.some((e) => e.event === 'error' && String(e.fmt).startsWith('failed to push some refs')) ? 'reported' : 'unknown';
  } catch { return 'unknown'; }
}

/** Commit attuale del branch sul remoto, chiesto al remoto: null se non esiste, undefined se non si può sapere. */
async function remoteTip(ctx: Context, target: PushTarget, pushUrl: string): Promise<string | null | undefined> {
  const { path } = ctx.repo;
  const ref = `${HEADS}${target.branch}`;
  try {
    const same = (await git(path, ['remote', 'get-url', target.remote])).trim() === pushUrl;
    const out = await git(path, ['ls-remote', same ? target.remote : pushUrl, ref], { signal: ctx.signal });
    return lines(out).map((l) => l.split('\t')).find(([, name]) => name === ref)?.[0] ?? null;
  } catch { return undefined; }
}

async function isAncestor(path: string, older: string, newer: string): Promise<boolean> {
  try { await git(path, ['merge-base', '--is-ancestor', older, newer]); return true; } catch { return false; }
}

interface Push { op: Extract<Operation, { op: 'push' | 'forcePush' }>; target: PushTarget; refspec: string; urls: string[]; trace: string }

/**
 * Git non ha dato esito positivo: il remoto può aver ricevuto tutto lo stesso. Restituisce normalmente solo se il push è confermato
 * sia da git sia dal remoto; altrimenti lancia l'errore, senza affermare ciò che non si è verificato.
 */
async function settlePush(ctx: Context, { op, target, refspec, urls, trace }: Push, error: GitError): Promise<void> {
  const { path } = ctx.repo;
  const name = `${target.remote}/${target.branch}`;
  const { stderr } = error;
  const uncertain = () => new GitError('cancelled', `Push annullato, ma ${name} potrebbe averlo già ricevuto: fai fetch per controllare`, stderr);
  if (error.code === 'cancelled') throw uncertain();
  if (urls.length > 1) {
    throw new GitError('failed', `${target.remote} ha più indirizzi e il push non è riuscito su tutti: leggi l'output di git per sapere quali lo hanno ricevuto`, stderr);
  }
  const end = await pushEnd(trace);
  if (end === 'hook') throw new GitError('failed', `L'hook pre-push ha fermato il push: nulla è stato inviato a ${name}. Leggi l'output`, stderr);
  if (accessDenied(stderr)) throw new GitError('auth', `Push su ${name} non riuscito: ${DENIED}`, stderr);
  const result = end === 'reported' ? pushResults(error.stdout, refspec, 1)[0] : undefined;
  const tip = result ? await remoteTip(ctx, target, urls[0]!) : undefined;
  if (ctx.signal.aborted) throw uncertain();
  if (result && tip !== undefined) {
    if (result.flag !== '!' && tip === op.sha) return;
    if (result.flag === '!' && tip !== op.sha) {
      if (result.summary.startsWith('[remote rejected]')) throw new GitError('rejected', `Il remoto ha rifiutato il push su ${name}: leggi l'output di git`, stderr);
      if (op.op === 'forcePush' && tip !== op.remoteSha) {
        throw new GitError('rejected', `${name} è cambiato rispetto al commit mostrato: fai fetch e ricontrolla prima di sostituirlo`, stderr);
      }
      if (op.op === 'push' && tip !== null && !await isAncestor(path, tip, op.sha)) {
        throw new GitError('rejected', `${name} contiene commit che qui mancano: fai fetch e integrali prima di riprovare`, stderr);
      }
    }
  }
  throw new GitError('failed', `Il push su ${name} non è riuscito: leggi l'output di git. Se l'invio era già iniziato, fai fetch per controllare`, stderr);
}

/** Come git push -u, che però non funziona quando si invia un hash. */
async function setUpstream(path: string, branch: string, target: PushTarget): Promise<boolean> {
  try {
    await git(path, ['config', '--replace-all', `branch.${branch}.remote`, target.remote], { mode: 'write' });
    await git(path, ['config', '--replace-all', `branch.${branch}.merge`, `${HEADS}${target.branch}`], { mode: 'write' });
    return true;
  } catch { return false; }
}

async function pushOperation(ctx: Context, op: Extract<Operation, { op: 'push' | 'forcePush' }>): Promise<string> {
  const { path } = ctx.repo;
  if (op.ref === 'HEAD') return invalid('HEAD è staccato: non c\'è un branch da inviare. Crea prima un branch');
  const refs = await readRefs(path);
  const row = op.ref.startsWith(HEADS) ? refs.find((r) => r.ref === op.ref) : undefined;
  if (!row) return invalid('Il branch da inviare non esiste');
  const integration = await integrationRef(path, ctx.ws);
  const tracked = await trackingOf(path, row);
  if (op.op === 'forcePush') {
    const names = [row.ref, row.upstream, tracked && `${HEADS}${tracked.branch}`];
    if (names.some((ref) => ref && isProtected(ref, integration))) {
      throw new GitError('protected', 'Il push forzato non è permesso sul branch di integrazione, né su develop, master e main');
    }
    if (!SHA.test(op.remoteSha) || /^0+$/.test(op.remoteSha)) return invalid('Il commit remoto da sostituire non è valido');
    if (!tracked || row.gone) return invalid('Il branch non segue un branch remoto esistente: non c\'è nulla da sostituire');
  }
  const target = await pushTarget(path, row, tracked, integration);
  const name = `${target.remote}/${target.branch}`;
  // on-demand e only invierebbero anche i submodule: di quella configurazione si tiene solo il controllo.
  const submodules = ['check', 'on-demand', 'only'].includes((await configValues(path, 'push.recurseSubmodules')).at(-1) ?? '') ? 'check' : 'no';
  const urls = lines(await git(path, ['remote', 'get-url', '--push', '--all', target.remote]));
  // Si invia l'hash, non il nome: tra il nostro controllo e la lettura di git il branch potrebbe muoversi.
  const refspec = `${op.sha}:${HEADS}${target.branch}`;
  const args = [
    'push', '--porcelain', '--no-follow-tags', `--recurse-submodules=${submodules}`,
    ...(op.op === 'forcePush' ? ['--no-force-if-includes', `--force-with-lease=${HEADS}${target.branch}:${op.remoteSha}`] : []),
    target.remote, refspec,
  ];
  if (await shaOf(path, op.ref) !== op.sha) throw new GitError('stale', 'Il branch è cambiato nel frattempo: nulla è stato inviato. Ricontrolla e riprova');
  if (ctx.signal.aborted) throw new GitError('cancelled', 'Operazione annullata');

  let note = '';
  let upToDate = false;
  const dir = await mkdtemp(join(tmpdir(), 'gitworkspaces-push-'));
  const trace = join(dir, 'trace');
  try {
    const out = await git(path, args, {
      mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput, trace,
      // Con mirror git rifiuta qualunque refspec.
      config: [[`remote.${target.remote}.mirror`, 'false']],
    });
    const results = pushResults(out, refspec, urls.length);
    upToDate = results.length > 0 && results.every((r) => r.flag === '=');
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    await settlePush(ctx, { op, target, refspec, urls, trace }, error);
    note = ' (il remoto lo ha ricevuto, poi la connessione si è interrotta: controlla l\'output)';
  } finally { await rm(dir, { recursive: true, force: true }); }
  if (target.follow && !await setUpstream(path, shortName(op.ref), target)) note += `, ma non è stato possibile impostare ${name} come branch seguito`;
  const short = await shortHash(path, op.sha);
  if (upToDate) return `${name} è già aggiornato: ${short}${note}`;
  return `${op.op === 'forcePush' ? 'Push forzato' : 'Push'} su ${name}: ${short}${note}`;
}

/** Un nome accettato da git e libero: "x" e "x/y" non possono esistere insieme. */
async function requireFreeName(path: string, name: string, refs: RefRow[]): Promise<void> {
  if (name.startsWith('-') || name === 'HEAD') invalid('Il nome del branch non è valido');
  // Con il riferimento intero git non espande espressioni come @{-1}.
  try { await git(path, ['check-ref-format', `${HEADS}${name}`]); } catch { invalid('Il nome del branch non è valido'); }
  const ref = `${HEADS}${name}`;
  const taken = refs.find((r) => r.ref === ref || r.ref.startsWith(`${ref}/`) || (r.ref.startsWith(HEADS) && ref.startsWith(`${r.ref}/`)));
  if (taken) invalid(taken.ref === ref ? `Esiste già un branch "${name}"` : `Il nome è incompatibile con il branch "${shortName(taken.ref)}"`);
}

/**
 * Un branch eliminato senza git branch -d lascia la propria configurazione, e il nuovo con lo stesso nome la erediterebbe:
 * seguirebbe un altro branch, e il primo push andrebbe lì.
 */
async function clearBranchConfig(path: string, name: string): Promise<void> {
  try { await git(path, ['config', '--remove-section', `branch.${name}`], { mode: 'write' }); } catch { /* di solito non c'è: decide il controllo che segue */ }
  for (const key of ['remote', 'merge', 'pushRemote', 'mergeOptions', 'rebase']) {
    if ((await configValues(path, `branch.${name}.${key}`)).length) {
      invalid(`La configurazione di git contiene ancora branch.${name}.${key}, di un branch precedente: toglila, poi riprova`);
    }
  }
}

async function createBranchOperation(ctx: Context, op: Extract<Operation, { op: 'createBranch' }>): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const refs = await readRefs(path);
  await requireFreeName(path, op.name, refs);
  if (SHA.test(op.from)) {
    try { await git(path, ['cat-file', '-e', `${op.from}^{commit}`]); } catch { return invalid('Il commit di partenza non esiste'); }
  } else if (!refs.some((r) => r.ref === op.from)) return invalid('Il punto di partenza non esiste: indica un branch, un tag o un commit');
  await clearBranchConfig(path, op.name);
  const note = await moveHead(ctx, {
    args: ['switch', '--no-guess', '--no-overwrite-ignore', '--no-track', '-c', op.name, op.from],
    arrived: async () => await currentRef(path) === `${HEADS}${op.name}`,
    creates: op.name,
  });
  return `Creato il branch ${op.name}${note}`;
}

async function switchOperation(ctx: Context, op: Extract<Operation, { op: 'switch' }>): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const refs = await readRefs(path);
  if (!refs.some((r) => r.ref === op.ref) || !(op.ref.startsWith(HEADS) || op.ref.startsWith(REMOTES))) return invalid('Il branch indicato non esiste');
  let name = shortName(op.ref);
  let args: string[] | null = null;
  if (op.ref.startsWith(REMOTES)) {
    const remote = (await remoteNames(path)).filter((r) => op.ref.startsWith(`${REMOTES}${r}/`)).sort((a, b) => b.length - a.length)[0];
    if (!remote) return invalid('Il branch appartiene a un remoto che non è più configurato');
    name = op.ref.slice(`${REMOTES}${remote}/`.length);
    const local = refs.find((r) => r.ref === `${HEADS}${name}`);
    if (local && local.upstream !== op.ref) return invalid(`Esiste già un branch locale "${name}" che non segue ${remote}/${name}`);
    if (!local) {
      await requireFreeName(path, name, refs);
      await clearBranchConfig(path, name);
      args = ['switch', '--no-guess', '--no-overwrite-ignore', '--track', '-c', name, op.ref];
    }
  }
  const ref = `${HEADS}${name}`;
  const creates = args ? name : undefined;
  if (args === null) {
    if (await currentRef(path) === ref) return `Sei già su ${name}`;
    if (name.startsWith('-')) return invalid('Il nome del branch comincia con un trattino: git non permette di passarci');
    args = ['switch', '--no-guess', '--no-overwrite-ignore', name]; // git switch accetta solo il nome breve, e lo cerca prima tra i branch
  }
  const note = await moveHead(ctx, { args, arrived: async () => await currentRef(path) === ref, creates });
  return `Ora sei su ${name}${note}`;
}

async function mergetoolOperation(ctx: Context): Promise<string> {
  const { path } = ctx.repo;
  const conflicted = async () => unmergedNames(await git(path, ['ls-files', '-u', '-z']));
  if ((await conflicted()).length === 0) return invalid('Non ci sono file in conflitto');
  // Senza configurazione git proverebbe da sé strumenti da terminale, che qui non si possono usare.
  const configured = (await configValues(path, 'merge.tool')).length > 0;
  if (!configured && !(await configValues(path, 'merge.guitool')).length) {
    return invalid('Nessuno strumento di merge configurato: imposta merge.tool (git config --global merge.tool "nome"), poi riprova');
  }
  let failure: GitError | null = null;
  try { await git(path, ['mergetool', ...(configured ? [] : ['--gui']), '--no-prompt'], { mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput }); } catch (error) {
    if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
    failure = error;
  }
  const left = await conflicted();
  if (left.length) throw new GitError('failed', `Restano file in conflitto: ${left.join(', ')}`, failure?.stderr);
  return 'Conflitti risolti';
}

/** Esegue un'operazione che scrive: restituisce il messaggio per l'utente, oppure lancia GitError. */
export async function execute(ctx: Context, operation: Operation): Promise<string> {
  switch (operation.op) {
    case 'stage':
    case 'unstage': return pathspecOperation(ctx, operation);
    case 'hunk': return hunkOperation(ctx, operation);
    case 'commit': return commitOperation(ctx, operation);
    case 'fetch': return fetchOperation(ctx);
    case 'pull': return pullOperation(ctx);
    case 'push':
    case 'forcePush': return pushOperation(ctx, operation);
    case 'createBranch': return createBranchOperation(ctx, operation);
    case 'switch': return switchOperation(ctx, operation);
    case 'mergetool': return mergetoolOperation(ctx);
  }
}
