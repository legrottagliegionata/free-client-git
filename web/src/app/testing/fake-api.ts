import { signal } from '@angular/core';
import type { BranchInfo, CommitDetail, DiffView, LogPage, RepoInfo, RepoStatus, ServerEvent, Ticket, Workspace } from '../../../../shared/api';
import { ApiError, type Api, type LogQuery, type UiChange } from '../core/api';

type Shape = { [K in keyof Api]: Api[K] };

export function workspace(id: string, over: Partial<Workspace> = {}): Workspace {
  return {
    id, name: id, roots: [`/progetti/${id}`], excluded: [], extra: [], order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

export function repo(name: string, over: Partial<RepoInfo> = {}): RepoInfo {
  return { id: name, name, folder: name, path: `/progetti/w1/${name}`, main: null, favorite: false, ...over };
}

export function status(id: string, over: Partial<RepoStatus> = {}): RepoStatus {
  return {
    id, head: 'a'.repeat(40), branch: 'develop', upstream: 'origin/develop', ahead: 0, behind: 0, otherAhead: 0, files: [], stash: 0,
    pending: null, lastFetch: null, hasRemote: true, integration: 'refs/remotes/origin/develop', ...over,
  };
}

export const changes = (count: number) => Array.from({ length: count }, (_, n) => ({ path: `f${n}.txt`, index: '.', worktree: 'M' }));

/** Server in memoria con la stessa forma di Api: le risposte si possono trattenere e gli eventi li manda il test. */
export class FakeApi implements Shape {
  readonly expired = signal(false);
  readonly folder = signal<string | null>(null);
  list: Workspace[] = [];
  proposals: Workspace[] = [];
  saved: Record<string, unknown> = {};
  reposBy = new Map<string, RepoInfo[]>();
  statusBy = new Map<string, RepoStatus[]>();
  ticketsBy = new Map<string, Ticket[]>();
  knownRefs: string[] = ['refs/remotes/origin/develop', 'refs/remotes/origin/main'];
  down = false;
  /** Build del server, come la manda con "alive". */
  build: string | undefined;
  /** Finestre che risultano aperte. */
  present = new Set<string>();
  /** Risposte della finestra di sistema che sceglie una cartella, in ordine; null se il sistema non ce l'ha. */
  folders: (string | null)[] | null = [];
  /** Modifiche dell'interfaccia ricevute, così come sono arrivate. */
  uiChanges: UiChange[] = [];
  /** Errore con cui rispondono le chiamate con questo nome. */
  errors = new Map<string, ApiError>();
  calls: { name: string; signal?: AbortSignal }[] = [];
  private gates = new Map<string, Promise<void>>();
  private listeners = new Set<{ push(event: ServerEvent): void; end(): void }>();

  add(ws: Workspace, repos: RepoInfo[] = [], statuses: RepoStatus[] = repos.map((r) => status(r.id))): void {
    this.list.push(ws);
    this.reposBy.set(ws.id, repos);
    this.statusBy.set(ws.id, statuses);
  }

  /** Trattiene le risposte con questo nome finché non si chiama la funzione restituita. */
  hold(name: string): () => void {
    let release = () => {};
    this.gates.set(name, new Promise((ok) => { release = () => { this.gates.delete(name); ok(); }; }));
    return release;
  }
  count(name: string): number { return this.calls.filter((c) => c.name === name).length; }
  /** Quante connessioni agli eventi sono aperte adesso. */
  streams(): number { return this.listeners.size; }
  emit(event: ServerEvent): void { for (const l of this.listeners) l.push(event); }
  drop(): void { for (const l of this.listeners) l.end(); }

  // Volutamente non guarda il segnale: una risposta può arrivare anche dopo l'annullamento.
  protected async enter(name: string, signal?: AbortSignal): Promise<void> {
    this.calls.push({ name, signal });
    if (this.down) throw new ApiError('GitWorkspaces non risponde', 0);
    await this.gates.get(name);
    const error = this.errors.get(name);
    if (error) throw error;
  }

  protected known(ws: string, id?: string): void {
    if (!this.list.some((w) => w.id === ws)) throw new ApiError('Workspace sconosciuto', 404);
    if (id !== undefined && !this.reposBy.get(ws)?.some((r) => r.id === id)) throw new ApiError('Repository sconosciuto', 404);
  }

  // Come integrationFor sul server: la scelta manuale vale solo se il branch esiste.
  private integrated(ws: string, line: RepoStatus): RepoStatus {
    const path = this.reposBy.get(ws)?.find((r) => r.id === line.id)?.path;
    const manual = path === undefined ? undefined : this.list.find((w) => w.id === ws)?.integration[path];
    return manual && this.knownRefs.includes(manual) ? { ...line, integration: manual } : line;
  }

  async openSession() { await this.enter('session'); }
  async ping() { return { app: 'gitworkspaces' }; }
  async presence(name: string, open: boolean) {
    await this.enter('presence');
    if (open) this.present.add(name); else this.present.delete(name);
  }
  async canChooseFolder() { return this.folders !== null; }
  async chooseFolder() { await this.enter('chooseFolder'); return this.folders?.shift() ?? null; }
  async workspaces() { await this.enter('workspaces'); return structuredClone(this.list); }
  async saveWorkspaces(list: Workspace[]) {
    await this.enter('saveWorkspaces');
    const invalid = (message: string) => new ApiError(message, 400, 'invalid');
    if (new Set(list.map((w) => w.id)).size !== list.length) throw invalid('Gli identificativi dei workspace devono essere diversi');
    for (const ws of list) {
      try { new RegExp(ws.ticketPattern); } catch { throw invalid(`L'espressione dei ticket di "${ws.name}" non è valida`); }
      const minutes = ws.autoFetchMinutes;
      if (minutes !== null && !(minutes >= 1 && minutes <= 1440)) throw invalid(`L'intervallo del fetch automatico di "${ws.name}" deve essere tra 1 e 1440 minuti`);
    }
    this.list = structuredClone(list);
    for (const ws of list) this.reposBy.set(ws.id, (this.reposBy.get(ws.id) ?? []).map((r) => ({ ...r, favorite: ws.favorites.includes(r.path) })));
    // Il server avvisa tutte le finestre, compresa quella che ha salvato.
    this.emit({ type: 'workspaces' });
    return structuredClone(list);
  }
  async propose(_folder: string, signal?: AbortSignal) { await this.enter('propose', signal); return structuredClone(this.proposals); }
  async repos(ws: string, signal?: AbortSignal) { await this.enter(`repos:${ws}`, signal); this.known(ws); return structuredClone(this.reposBy.get(ws) ?? []); }
  /** Una riga alla volta e non nell'ordine dell'elenco, come arrivano dal server. */
  async *status(ws: string, id?: string, signal?: AbortSignal) {
    const all = structuredClone(this.statusBy.get(ws) ?? []).map((line) => this.integrated(ws, line)).reverse();
    await this.enter(id === undefined ? `status:${ws}` : `status:${ws}:${id}`, signal);
    this.known(ws, id);
    for (const line of all) {
      if (id !== undefined && line.id !== id) continue;
      await null;
      yield line;
    }
  }
  async tickets(ws: string, signal?: AbortSignal) { await this.enter(`tickets:${ws}`, signal); return structuredClone(this.ticketsBy.get(ws) ?? []); }
  async branches(..._asked: Parameters<Api['branches']>): Promise<BranchInfo[]> { return []; }
  async log(ws: string, repo: string, o: LogQuery = {}, _signal?: AbortSignal): Promise<LogPage> {
    await this.enter('log');
    this.known(ws, repo);
    if (o.ref && !this.knownRefs.includes(o.ref)) throw new ApiError('Riferimento non valido', 400, 'invalid');
    return { commits: [], more: false, version: '', shallow: false };
  }
  async commit(_ws: string, _repo: string, sha: string): Promise<CommitDetail> {
    const nobody = { name: '', email: '', date: 0 };
    return { sha, parents: [], refs: [], author: nobody, committer: nobody, body: '', files: [] };
  }
  async diff(..._asked: Parameters<Api['diff']>): Promise<DiffView> { return { digest: '', binary: false, truncated: false, hunkable: false, header: '', hunks: [] }; }
  async replaced() { return { remoteSha: '', commits: [], integrated: true }; }
  async *run() {}
  async jobs() { return []; }
  async cancel() { return { cancelled: false }; }
  async groupPreview() { return []; }
  async *groupRun() {}
  async ui() { await this.enter('ui'); return structuredClone(this.saved); }
  async saveUi(change: UiChange) {
    await this.enter('saveUi');
    this.uiChanges.push(structuredClone(change));
    const { workspaces, ...general } = structuredClone(change);
    this.saved = { ...this.saved, ...general, ...(workspaces ? { workspaces: { ...this.saved['workspaces'] as object, ...workspaces } } : {}) };
    return this.saved;
  }
  async *lines<T>(): AsyncGenerator<T, void, undefined> {}

  async *events(signal: AbortSignal): AsyncGenerator<ServerEvent> {
    await this.enter('events', signal);
    const queue: (ServerEvent | null)[] = [{ type: 'alive', build: this.build }];
    let wake = () => {};
    const listener = { push: (event: ServerEvent) => { queue.push(event); wake(); }, end: () => { queue.push(null); wake(); } };
    this.listeners.add(listener);
    signal.addEventListener('abort', listener.end);
    try {
      for (;;) {
        while (queue.length) {
          const event = queue.shift()!;
          if (event === null) return;
          yield event;
        }
        await new Promise<void>((ok) => { wake = ok; });
      }
    } finally { this.listeners.delete(listener); }
  }
}
