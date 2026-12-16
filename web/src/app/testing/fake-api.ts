import { signal } from '@angular/core';
import type { RepoInfo, RepoStatus, ServerEvent, Ticket, Workspace } from '../../../../shared/api';
import { ApiError, type Api } from '../core/api';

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
  list: Workspace[] = [];
  proposals: Workspace[] = [];
  saved: Record<string, unknown> = {};
  reposBy = new Map<string, RepoInfo[]>();
  statusBy = new Map<string, RepoStatus[]>();
  ticketsBy = new Map<string, Ticket[]>();
  knownRefs: string[] = ['refs/remotes/origin/develop', 'refs/remotes/origin/main'];
  down = false;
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
  emit(event: ServerEvent): void { for (const l of this.listeners) l.push(event); }
  drop(): void { for (const l of this.listeners) l.end(); }

  // Volutamente non guarda il segnale: una risposta può arrivare anche dopo l'annullamento.
  private async enter(name: string, signal?: AbortSignal): Promise<void> {
    this.calls.push({ name, signal });
    if (this.down) throw new ApiError('GitWorkspaces non risponde', 0);
    await this.gates.get(name);
  }

  async openSession() { await this.enter('session'); }
  async ping() { return { app: 'gitworkspaces' }; }
  async workspaces() { await this.enter('workspaces'); return structuredClone(this.list); }
  async saveWorkspaces(list: Workspace[]) {
    await this.enter('saveWorkspaces');
    this.list = structuredClone(list);
    for (const ws of list) this.reposBy.set(ws.id, (this.reposBy.get(ws.id) ?? []).map((r) => ({ ...r, favorite: ws.favorites.includes(r.path) })));
    return structuredClone(list);
  }
  async propose(_folder: string, signal?: AbortSignal) { await this.enter('propose', signal); return structuredClone(this.proposals); }
  async repos(ws: string, signal?: AbortSignal) { await this.enter(`repos:${ws}`, signal); return structuredClone(this.reposBy.get(ws) ?? []); }
  async *status(ws: string, id?: string, signal?: AbortSignal) {
    const all = structuredClone(this.statusBy.get(ws) ?? []);
    await this.enter(id === undefined ? `status:${ws}` : `status:${ws}:${id}`, signal);
    for (const line of all) if (id === undefined || line.id === id) yield line;
  }
  async tickets(ws: string, signal?: AbortSignal) { await this.enter(`tickets:${ws}`, signal); return structuredClone(this.ticketsBy.get(ws) ?? []); }
  async branches() { return []; }
  async log(_ws: string, _repo: string, o: { ref?: string | null } = {}) {
    await this.enter('log');
    if (o.ref && !this.knownRefs.includes(o.ref)) throw new ApiError('Riferimento non valido', 400, 'invalid');
    return { commits: [], more: false };
  }
  async commit() { return { body: '', files: [] }; }
  async diff() { return { digest: '', binary: false, truncated: false, hunkable: false, header: '', hunks: [] }; }
  async replaced() { return { remoteSha: '', commits: [], integrated: true }; }
  async *run() {}
  async jobs() { return []; }
  async cancel() { return { cancelled: false }; }
  async groupPreview() { return []; }
  async *groupRun() {}
  async ui() { await this.enter('ui'); return structuredClone(this.saved); }
  async saveUi(state: Record<string, unknown>) { await this.enter('saveUi'); this.saved = structuredClone(state); return state; }
  async *lines<T>(): AsyncGenerator<T, void, undefined> {}

  async *events(signal: AbortSignal): AsyncGenerator<ServerEvent> {
    await this.enter('events', signal);
    const queue: (ServerEvent | null)[] = [{ type: 'alive' }];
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
