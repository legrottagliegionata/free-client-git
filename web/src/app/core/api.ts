import { Service, signal } from '@angular/core';
import type {
  BranchInfo, CommitDetail, DiffView, ErrorCode, FoundRepo, GroupAction, GroupLine, GroupRow, GroupTarget, JobInfo, JobLine, LogPage, Operation, Replaced,
  RepoId, RepoInfo, RepoStatus, SavedDraft, ServerEvent, Ticket, Workspace,
} from '../../../../shared/api';

const TOKEN_KEY = 'gitworkspaces-token';
const TOKEN_HEADER = 'x-gitworkspaces-token';

/** known: versione del grafo già letta; se è ancora quella i commit non arrivano. */
export interface LogQuery { ref?: string | null; skip?: number; limit?: number; known?: string }
export type DiffSource = { sha: string } | { staged: boolean };

/** Ciò che cambia dello stato dell'interfaccia: il server sostituisce solo le voci presenti, e dei workspace solo quelli indicati. */
export interface UiChange { active?: string | null; sidebar?: boolean; layout?: { side: number | null; diff: number | null }; colors?: Record<string, number>; workspaces?: Record<string, unknown>; drafts?: DraftChange }
/** Per repository e per finestra: la bozza, oppure quella da togliere, se è ancora quella di quell'istante. */
export type DraftChange = Record<RepoId, Record<string, SavedDraft | { gone: number }>>;

/** status 0: il server non ha risposto. Il messaggio è pensato per l'utente. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: ErrorCode) {
    super(message);
    this.name = 'ApiError';
  }
}

interface Options {
  query?: Record<string, string | number | null | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  keepalive?: boolean;
}

const unreachable = () => new ApiError('GitWorkspaces non risponde', 0);

@Service()
export class Api {
  /** Il token manca o non vale più: si riapre GitWorkspaces dalla sua icona. */
  readonly expired = signal(false);
  /** Cartella indicata a chi ha avviato GitWorkspaces, da proporre per nuovi workspace. */
  readonly folder = signal<string | null>(null);
  private token: string | null = null;
  private code: string | null = null;

  /** Scambia il codice monouso dell'indirizzo con il token; senza codice usa il token già salvato. */
  async openSession(): Promise<void> {
    const code = new URLSearchParams(location.hash.slice(1)).get('c');
    if (code !== null) {
      history.replaceState(null, '', location.pathname + location.search);
      this.code = code;
    }
    this.token = localStorage.getItem(TOKEN_KEY);
    if (this.code) {
      try {
        const response = await this.send('POST', '/api/session', { body: { code: this.code } });
        const session = await response.json() as { token: string; folder?: string };
        this.token = session.token;
        this.folder.set(session.folder ?? null);
        localStorage.setItem(TOKEN_KEY, this.token);
      } catch (error) {
        // Codice scaduto o già usato: può valere ancora il token salvato.
        if (!(error instanceof ApiError && error.status === 401)) throw error;
      }
      this.code = null;
    }
    this.expired.set(this.token === null);
  }

  ping(): Promise<{ app: string }> { return this.json('GET', '/api/ping'); }
  /** keepalive: il saluto parte anche se la finestra si sta chiudendo. */
  async presence(window: string, open: boolean): Promise<void> { await this.send('POST', '/api/presence', { body: { window, open }, keepalive: !open }); }

  async canChooseFolder(): Promise<boolean> { return (await this.json<{ available: boolean }>('GET', '/api/folder')).available; }
  /** Apre la finestra di sistema sul computer e aspetta la scelta; null se l'utente annulla. */
  async chooseFolder(): Promise<string | null> { return (await this.json<{ folder: string | null }>('POST', '/api/folder', { body: {} })).folder; }

  workspaces(): Promise<Workspace[]> { return this.json('GET', '/api/workspaces'); }
  saveWorkspaces(list: Workspace[]): Promise<Workspace[]> { return this.json('PUT', '/api/workspaces', { body: list }); }
  /** Dice se un percorso è un repository, e quale. */
  repository(path: string): Promise<FoundRepo> { return this.json('POST', '/api/repository', { body: { path } }); }
  propose(folder: string, signal?: AbortSignal): Promise<Workspace[]> { return this.json('POST', '/api/workspaces/propose', { body: { folder }, signal }); }

  repos(ws: string, signal?: AbortSignal): Promise<RepoInfo[]> { return this.json('GET', '/api/repos', { query: { ws }, signal }); }
  /** full: solo questi repository; senza, tutti. shared: altri di cui sono cambiati solo i riferimenti, comuni a un repository e ai suoi worktree. */
  status(ws: string, full?: readonly RepoId[], signal?: AbortSignal, shared: readonly RepoId[] = []): AsyncIterable<RepoStatus> {
    return this.lines('GET', '/api/status', { query: { ws, repo: full && full.join(','), shared: shared.length ? shared.join(',') : undefined }, signal });
  }
  /** changed: i soli repository cambiati dall'ultima lettura; senza, il server rilegge tutto. */
  tickets(ws: string, signal?: AbortSignal, changed: readonly RepoId[] | null = null): Promise<Ticket[]> {
    return this.json('GET', '/api/tickets', { query: changed ? { ws, changed: changed.join(',') } : { ws }, signal });
  }
  branches(ws: string, repo: RepoId, signal?: AbortSignal): Promise<BranchInfo[]> { return this.json('GET', '/api/branches', { query: { ws, repo }, signal }); }
  log(ws: string, repo: RepoId, o: LogQuery = {}, signal?: AbortSignal): Promise<LogPage> {
    return this.json('GET', '/api/log', { query: { ws, repo, ...o }, signal });
  }
  commit(ws: string, repo: RepoId, sha: string, signal?: AbortSignal): Promise<CommitDetail> { return this.json('GET', '/api/commit', { query: { ws, repo, sha }, signal }); }
  diff(ws: string, repo: RepoId, file: { path: string; old?: string }, source: DiffSource, signal?: AbortSignal): Promise<DiffView> {
    const from = 'sha' in source ? { sha: source.sha } : { staged: String(source.staged) };
    return this.json('GET', '/api/diff', { query: { ws, repo, path: file.path, old: file.old, ...from }, signal });
  }
  /** Com'è adesso un file della cartella: la prima parte del suo segno. Costa pochissimo. */
  file(ws: string, repo: RepoId, path: string, signal?: AbortSignal): Promise<{ work: string }> { return this.json('GET', '/api/file', { query: { ws, repo, path }, signal }); }
  replaced(ws: string, repo: RepoId, ref: string, signal?: AbortSignal): Promise<Replaced> { return this.json('GET', '/api/replaced', { query: { ws, repo, ref }, signal }); }

  /** signal: smette di leggere la risposta; l'operazione continua. */
  run(ws: string, repo: RepoId, operation: Operation, signal?: AbortSignal): AsyncIterable<JobLine> { return this.lines('POST', '/api/run', { body: { ws, repo, operation }, signal }); }
  jobs(ws: string): Promise<JobInfo[]> { return this.json('GET', '/api/jobs', { query: { ws } }); }
  /** force: senza più aspettare gli hook che stanno finendo. */
  cancel(job: string, force = false): Promise<{ cancelled: boolean }> { return this.json('POST', '/api/cancel', { body: force ? { job, force } : { job } }); }
  groupPreview(ws: string, action: GroupAction, targets: GroupTarget[], signal?: AbortSignal): Promise<GroupRow[]> {
    return this.json('POST', '/api/group/preview', { body: { ws, action, targets }, signal });
  }
  groupRun(ws: string, action: GroupAction, targets: GroupTarget[], signal?: AbortSignal): AsyncIterable<GroupLine> { return this.lines('POST', '/api/group/run', { body: { ws, action, targets }, signal }); }

  ui(): Promise<Record<string, unknown>> { return this.json('GET', '/api/ui'); }
  /** keepalive: la richiesta arriva al server anche se la finestra si sta chiudendo. */
  saveUi(change: UiChange, keepalive = false): Promise<Record<string, unknown>> { return this.json('PUT', '/api/ui', { body: change, keepalive }); }
  events(signal: AbortSignal): AsyncIterable<ServerEvent> { return this.lines('GET', '/api/events', { signal }); }

  /** Risposta a righe NDJSON: un valore per riga, appena arriva. Chi smette di leggere chiude la connessione. */
  async *lines<T>(method: 'GET' | 'POST', path: string, options: Options = {}): AsyncGenerator<T, void, undefined> {
    const response = await this.send(method, path, options);
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let rest = '';
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((error: unknown) => {
          throw options.signal?.aborted ? error : unreachable();
        });
        if (done) break;
        const parts = (rest + decoder.decode(value, { stream: true })).split('\n');
        rest = parts.pop() ?? '';
        for (const part of parts) if (part) yield JSON.parse(part) as T;
      }
      // Ogni riga finisce con un a capo: un resto vuol dire che il server si è interrotto a metà.
      if (rest) throw unreachable();
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  private async json<T>(method: string, path: string, options: Options = {}): Promise<T> {
    return await (await this.send(method, path, options)).json() as T;
  }

  private async send(method: string, path: string, { query = {}, body, signal, keepalive }: Options): Promise<Response> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) params.set(key, String(value));
    const headers: Record<string, string> = {};
    if (this.token !== null) headers[TOKEN_HEADER] = this.token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const address = params.size ? `${path}?${params}` : path;
    let response: Response;
    try {
      response = await fetch(address, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, keepalive });
    } catch (error) {
      throw signal?.aborted ? error : unreachable();
    }
    if (response.ok) return response;
    const detail = await response.json().catch(() => null) as { error?: string; code?: ErrorCode } | null;
    if (response.status === 401 && path !== '/api/session') this.expired.set(true);
    throw new ApiError(detail?.error ?? `Errore ${response.status}`, response.status, detail?.code);
  }
}
