import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Operation, RepoInfo, Workspace } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { readDiff } from './read';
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
      for (const path of paths) {
        if (typeof path !== 'string' || path === '' || !insideRepo(path)) return invalid('Un percorso non è valido: deve essere interno al repository');
      }
      return { op: value.op, paths: paths as string[] };
    }
    case 'hunk': {
      exact(value, ['op', 'path', 'staged', 'hunk', 'digest']);
      const path = text(value, 'path');
      if (!insideRepo(path)) return invalid('Il percorso non è valido: deve essere interno al repository');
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
    const asked = op.paths.map((p) => p.replace(/\/+$/, ''));
    const names = unmergedNames(await git(ctx.repo.path, ['ls-files', '-u', '-z']))
      .filter((name) => asked.some((p) => name === p || name.startsWith(`${p}/`)));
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

/** Solo ciò che git scrive di suo: l'output di un hook può contenere qualunque frase, quindi non decide nulla. */
async function commitFailure(repo: RepoInfo, stderr: string): Promise<GitError> {
  const lock = LOCK_MESSAGE.exec(stderr)?.[1];
  if (lock && await exists(lock)) {
    return new GitError('locked', 'Un altro processo git sta usando il repository: attendi che finisca e riprova', stderr);
  }
  let signing = false;
  try { signing = (await git(repo.path, ['config', '--type=bool', '--get', 'commit.gpgsign'])).trim() === 'true'; } catch { /* non impostato */ }
  const failedToSign = /^fatal: failed to write commit object/m.test(stderr) && /^error: .*(?:sign|key|agent)/im.test(stderr);
  const noSshKey = /^fatal: either user\.signingkey or gpg\.ssh\.defaultKeyCommand needs to be configured/m.test(stderr);
  if (signing && (failedToSign || noSshKey)) {
    return new GitError('auth', 'La firma del commit non è riuscita: controlla la chiave di firma (GPG o SSH) e riprova', stderr);
  }
  return new GitError('failed', 'Il commit non è riuscito: leggi l\'output di git qui sopra (un hook potrebbe averlo rifiutato)', stderr);
}

const words = (output: string) => output.trim().split(/\s+/).filter(Boolean);

/** Il commit in cima a HEAD è quello che abbiamo chiesto noi: stessi genitori e stesso messaggio dopo la pulizia. */
async function isOurs(repo: RepoInfo, expectedParents: string[], message: string): Promise<boolean> {
  try {
    const [, ...parents] = words(await git(repo.path, ['rev-list', '--parents', '-n1', 'HEAD']));
    if (parents.length !== expectedParents.length || parents.some((p, i) => p !== expectedParents[i])) return false;
    const wanted = await git(repo.path, ['stripspace'], { input: message });
    const actual = await git(repo.path, ['log', '-1', '--format=%B', 'HEAD']);
    return actual.trimEnd() === wanted.trimEnd();
  } catch { return false; }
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
  let interruptedHook = false;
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
    if (!(await isOurs(repo, expectedParents, op.message))) {
      throw new GitError('stale', 'Un altro programma ha creato un commit nel frattempo: nulla di ciò che hai preparato è stato committato. Ricarica lo stato e riprova', error.stderr);
    }
    interruptedHook = true;
  }
  let short = '';
  try { short = (await git(repo.path, ['rev-parse', '--short', 'HEAD'])).trim(); } catch { /* il commit è comunque riuscito */ }
  const done = `${op.amend ? 'Commit corretto' : 'Commit creato'}${short ? `: ${short}` : ''}`;
  return interruptedHook ? `${done} (un hook finale è stato interrotto o è fallito: controlla l'output)` : done;
}

/** Esegue un'operazione che scrive: restituisce il messaggio per l'utente, oppure lancia GitError. */
export async function execute(ctx: Context, operation: Operation): Promise<string> {
  switch (operation.op) {
    case 'stage':
    case 'unstage': return pathspecOperation(ctx, operation);
    case 'hunk': return hunkOperation(ctx, operation);
    case 'commit': return commitOperation(ctx, operation);
    default: return invalid('Questa operazione non è ancora disponibile');
  }
}
