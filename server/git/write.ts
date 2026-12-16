import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Operation, RepoInfo, Workspace } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { readDiff } from './read';
import { git, GitError } from './run';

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

async function hunkOperation(ctx: Context, op: Extract<Operation, { op: 'hunk' }>): Promise<string> {
  const view = await readDiff(ctx.repo.path, { staged: op.staged }, { path: op.path });
  if (view.digest !== op.digest) throw new GitError('stale', 'Il file è cambiato nel frattempo: ricarica le differenze e riprova');
  if (!view.hunkable) {
    return invalid('Questo file non si può gestire a blocchi (binario, non UTF-8, collegamento simbolico o in conflitto): usa il file intero');
  }
  const chosen = view.hunks[op.hunk];
  if (!chosen) return invalid('Il blocco indicato non esiste: ricarica le differenze');
  // Il cambio di modo appartiene al file, non al blocco: non deve seguirlo nello stage.
  const header = view.header.split('\n').filter((l) => !/^(?:old|new) mode /.test(l)).join('\n');
  const patch = `${header}\n${chosen.header}\n${chosen.lines.join('\n')}\n`;
  try {
    await git(ctx.repo.path, ['apply', '--cached', ...(op.staged ? ['--reverse'] : []), '--whitespace=nowarn', '-'], {
      mode: 'write', input: patch, signal: ctx.signal, onOutput: ctx.onOutput,
    });
  } catch (error) {
    explain(error, 'Il blocco non si può applicare: ricarica le differenze e riprova');
  }
  return op.staged ? 'Blocco tolto dallo stage' : 'Blocco messo in stage';
}

const NO_IDENTITY = /Author identity unknown|Committer identity unknown|unable to auto-detect email address|empty ident name/i;

async function hasHead(path: string): Promise<boolean> {
  try { await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD']); return true; } catch { return false; }
}

async function commitOperation(ctx: Context, op: Extract<Operation, { op: 'commit' }>): Promise<string> {
  const { repo } = ctx;
  const merging = await exists(join((await repoPaths(repo.path)).gitDir, 'MERGE_HEAD'));
  if (op.amend) {
    if (!(await hasHead(repo.path))) return invalid('Non c\'è ancora nessun commit da correggere');
    if (merging) return invalid('Durante un merge non si può correggere l\'ultimo commit: concludi prima il merge');
  } else if (!merging) {
    // Concludere un merge è lecito anche senza differenze; altrimenti serve almeno una modifica in stage.
    const staged = await git(repo.path, ['diff', '--cached', '--name-only', '-z']);
    if (staged === '') return invalid('Non c\'è nulla in stage');
  }
  try {
    await git(repo.path, ['commit', ...(op.amend ? ['--amend'] : []), '--cleanup=whitespace', '-F', '-'], {
      mode: 'write', input: op.message, signal: ctx.signal, onOutput: ctx.onOutput,
    });
  } catch (error) {
    if (error instanceof GitError && NO_IDENTITY.test(error.stderr)) {
      return invalid('Git non sa chi sei: imposta user.name e user.email (git config --global user.name "Nome" e git config --global user.email "indirizzo"), poi riprova');
    }
    explain(error, 'Il commit non è riuscito: leggi l\'output di git (un hook potrebbe averlo rifiutato)');
  }
  // Il commit esiste già: un'interruzione tardiva non deve farlo sembrare fallito.
  let short = '';
  try { short = (await git(repo.path, ['rev-parse', '--short', 'HEAD'])).trim(); } catch { /* il commit è comunque riuscito */ }
  return `${op.amend ? 'Commit corretto' : 'Commit creato'}${short ? `: ${short}` : ''}`;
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
