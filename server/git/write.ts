import { isAbsolute, posix } from 'node:path';
import type { Operation, RepoInfo, Seen, Workspace } from '../../shared/api';
import { createBranchOperation, mergetoolOperation, switchOperation } from './branch-ops';
import { commitOperation, hunkOperation, invalid, pathspecOperation } from './commit';
import { fetchOperation, pullOperation, pushOperation } from './sync';

export interface Context {
  repo: RepoInfo;
  ws: Workspace;
  signal: AbortSignal;
  onOutput(text: string): void;
  /** Da chiamare se l'output serve anche quando l'esito è positivo. */
  keepOutput?(): void;
  /** Da chiamare se l'operazione riesce con una riserva che l'utente deve leggere. */
  caution?(): void;
  /** Nessuno ha chiesto l'operazione: git non deve aprire richieste di credenziali. */
  unattended?: boolean;
}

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

const PENDING: readonly unknown[] = ['rebase', 'merge', 'cherry-pick', 'revert', null] satisfies Seen['pending'][];

function seenOf(value: unknown): Seen {
  const wrong = () => invalid('Il campo "seen" dell\'operazione non è valido');
  if (!isRecord(value)) return wrong();
  exact(value, ['head', 'branch', 'pending', 'staged']);
  const { head, branch, pending, staged } = value;
  if ([head, branch, staged].some((part) => part !== null && typeof part !== 'string') || !PENDING.includes(pending)) return wrong();
  return value as unknown as Seen;
}

/** La destinazione di un push che l'utente ha visto, se indicata. */
const shown = (value: Record<string, unknown>) => (value.destination === undefined ? {} : { destination: text(value, 'destination') });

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
      exact(value, ['op', 'message', 'amend', 'seen']);
      if (typeof value.amend !== 'boolean') return invalid('Il campo "amend" deve essere vero o falso');
      if (typeof value.message !== 'string' || value.message.trim() === '' || value.message.includes('\0')) return invalid('Scrivi il messaggio del commit');
      return { op: 'commit', message: value.message, amend: value.amend, ...(value.seen === undefined ? {} : { seen: seenOf(value.seen) }) };
    }
    case 'fetch':
    case 'pull':
    case 'mergetool':
      exact(value, ['op']);
      return { op: value.op };
    case 'push':
      exact(value, ['op', 'ref', 'sha', 'destination']);
      return { op: 'push', ref: text(value, 'ref'), sha: text(value, 'sha'), ...shown(value) };
    case 'forcePush':
      exact(value, ['op', 'ref', 'sha', 'remoteSha', 'destination']);
      return { op: 'forcePush', ref: text(value, 'ref'), sha: text(value, 'sha'), remoteSha: text(value, 'remoteSha'), ...shown(value) };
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
