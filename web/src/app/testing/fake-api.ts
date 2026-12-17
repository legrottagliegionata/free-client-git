import { signal } from '@angular/core';
import type {
  BranchInfo, CommitDetail, DiffView, FoundRepo, GroupAction, GroupLine, GroupResult, GroupRow, GroupTarget, JobInfo, JobLine, LogPage, Operation, Outcome as End, Replaced, RepoInfo, RepoStatus, ServerEvent, Ticket, TicketBranch, Workspace,
} from '../../../../shared/api';
import { mergeDrafts } from '../../../../server/workspace/drafts';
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
    pending: null, lastFetch: null, hasRemote: true, remote: 'origin', integration: 'refs/remotes/origin/develop', ...over,
  };
}

export const changes = (count: number) => Array.from({ length: count }, (_, n) => ({ path: `f${n}.txt`, index: '.', worktree: 'M' }));

export const SHA = 'b'.repeat(40);

export function branch(name: string, over: Partial<BranchInfo> = {}): BranchInfo {
  return { ref: `refs/heads/${name}`, sha: SHA, upstream: `refs/remotes/origin/${name}`, gone: false, ahead: 0, behind: 0, missing: 1, late: 0, state: 'pushed', hint: null, worktree: null, ...over };
}

export const inRepo = (id: string, info: BranchInfo): TicketBranch => ({ repo: id, remoteOnly: false, branch: info });
export const onRemote = (id: string, name: string): TicketBranch => ({ repo: id, remoteOnly: true, branch: branch(name, { ref: `refs/remotes/origin/${name}` }) });

/** Un ticket con i branch raggruppati per nome, come li manda il server. */
export function ticket(code: string | null, branches: TicketBranch[], closed = false): Ticket {
  const groups = Map.groupBy(branches, (b) => b.branch.ref.replace(/^refs\/(heads|remotes\/origin)\//, ''));
  return { code, closed, groups: [...groups].map(([name, some]) => ({ name, branches: some })) };
}

/** Riga dell'anteprima: senza altro, un branch da inviare e già selezionato. */
export function groupRow(id: string, name: string | null, over: Partial<GroupRow> = {}): GroupRow {
  const { destination, warning } = { destination: name === null ? null : `origin/${name}`, warning: null, ...over };
  const target = { repo: id, ref: name === null ? null : `refs/heads/${name}`, sha: name === null ? null : SHA, destination, warning };
  return { target, commits: 1, selected: true, skip: null, ...over, destination, warning };
}

type Outcome = Omit<GroupResult, 'target'>;

/** Server in memoria con la stessa forma di Api: le risposte si possono trattenere e gli eventi li manda il test. */
export class FakeApi implements Shape {
  readonly expired = signal(false);
  readonly folder = signal<string | null>(null);
  list: Workspace[] = [];
  proposals: Workspace[] = [];
  /** Repository che si riconoscono, per percorso. */
  found = new Map<string, FoundRepo>();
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
  /** Configurazioni salvate, dalla prima all'ultima. */
  savedLists: Workspace[][] = [];
  /** Errore con cui rispondono le chiamate con questo nome. */
  errors = new Map<string, ApiError>();
  calls: { name: string; signal?: AbortSignal }[] = [];
  /** Righe da cui si ricavano le anteprime: quelle chieste, o tutte senza bersagli. */
  groupRows: GroupRow[] = [];
  /** Esito di un bersaglio, per repository: gli altri riescono. Si può trattenere con hold('result:<repo>'). */
  outcomes = new Map<string, Outcome>();
  previews: { action: GroupAction; targets: GroupTarget[] }[] = [];
  runs: { action: GroupAction; targets: GroupTarget[] }[] = [];
  jobList: JobInfo[] = [];
  /** Operazioni su un repository arrivate al server. Ognuna si può trattenere in corso con hold('end:<op>'). */
  operations: { repo: string; operation: Operation }[] = [];
  /** Com'è andata un'operazione, per tipo, e che cosa ha scritto git: le altre riescono in silenzio. */
  ends = new Map<Operation['op'], Partial<End> & { output?: string }>();
  /** Che cosa cambia nel repository un'operazione riuscita. */
  effect: (repo: string, operation: Operation) => void = () => {};
  /** La risposta di run si interrompe dopo l'output, mentre il lavoro continua. */
  cutRun = false;
  /** Segno del contenuto di un file nella cartella: cambiarlo è come scriverci, e non dà eventi. */
  works = new Map<string, string>();
  replacedBy = new Map<string, Partial<Omit<Replaced, 'total'>> & { total?: Partial<Replaced['total']> }>();
  /** Repository indicati da ogni lettura dello stato che non è di tutti. */
  statusReads: { full: string[]; shared: string[] }[] = [];
  /** Repository indicati da ogni lettura dei ticket; null: tutti. */
  ticketReads: (string[] | null)[] = [];
  bodies = new Map<string, string>();
  /** Dopo quanti esiti la risposta di groupRun si interrompe, mentre il lavoro continua. */
  cutAfter: number | null = null;
  private cancels = new Map<string, () => void>();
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
    this.savedLists.push(structuredClone(list));
    this.list = structuredClone(list);
    for (const ws of list) this.reposBy.set(ws.id, (this.reposBy.get(ws.id) ?? []).map((r) => ({ ...r, favorite: ws.favorites.includes(r.path) })));
    // Il server avvisa tutte le finestre, compresa quella che ha salvato.
    this.emit({ type: 'workspaces' });
    return structuredClone(list);
  }
  async repository(path: string) {
    await this.enter('repository');
    const repo = this.found.get(path);
    if (!repo) throw new ApiError('Questa cartella non è un repository git', 400, 'invalid');
    return repo;
  }
  async propose(_folder: string, signal?: AbortSignal) { await this.enter('propose', signal); return structuredClone(this.proposals); }
  async repos(ws: string, signal?: AbortSignal) { await this.enter(`repos:${ws}`, signal); this.known(ws); return structuredClone(this.reposBy.get(ws) ?? []); }
  /** Una riga alla volta e non nell'ordine dell'elenco, come arrivano dal server. */
  async *status(ws: string, full?: readonly string[], signal?: AbortSignal, shared: readonly string[] = []) {
    const all = structuredClone(this.statusBy.get(ws) ?? []).map((line) => this.integrated(ws, line)).map((line) => ({ ...line, files: line.files.map((f) => ({ ...f, mark: f.mark ?? `${this.works.get(f.path) ?? 'w1'} ${f.index}` })) })).reverse();
    const asked = full && [...full, ...shared];
    if (full) this.statusReads.push({ full: [...full], shared: [...shared] });
    // Trattenere un repository trattiene solo le richieste che lo comprendono.
    if (full) await Promise.all([...full.map((id) => this.enter(`status:${ws}:${id}`, signal)), ...shared.map((id) => this.enter(`shared:${ws}:${id}`, signal))]);
    else await this.enter(`status:${ws}`, signal);
    this.known(ws);
    if (asked?.length && !this.reposBy.get(ws)?.some((r) => asked.includes(r.id))) throw new ApiError('Repository sconosciuto', 404);
    for (const line of all) {
      if (asked && !asked.includes(line.id)) continue;
      await null;
      yield line;
    }
  }
  async tickets(ws: string, signal?: AbortSignal, changed: readonly string[] | null = null) { this.ticketReads.push(changed && [...changed]); await this.enter(`tickets:${ws}`, signal); return structuredClone(this.ticketsBy.get(ws) ?? []); }
  async branches(..._asked: Parameters<Api['branches']>): Promise<BranchInfo[]> { return []; }
  async log(ws: string, repo: string, o: LogQuery = {}, _signal?: AbortSignal): Promise<LogPage> {
    await this.enter('log');
    this.known(ws, repo);
    if (o.ref && !this.knownRefs.includes(o.ref)) throw new ApiError('Riferimento non valido', 400, 'invalid');
    return { commits: [], more: false, version: '', shallow: false };
  }
  async commit(_ws: string, _repo: string, sha: string): Promise<CommitDetail> {
    await this.enter('commit');
    const nobody = { name: '', email: '', date: 0 };
    return { sha, parents: [], refs: [], author: nobody, committer: nobody, body: this.bodies.get(sha) ?? '', files: [] };
  }
  async diff(..._asked: Parameters<Api['diff']>): Promise<DiffView> { return { digest: '', binary: false, truncated: false, hunkable: false, header: '', hunks: [] }; }
  async file(_ws: string, _repo: string, path: string): Promise<{ work: string }> { await this.enter('file'); return { work: this.works.get(path) ?? 'w1' }; }
  async replaced(_ws: string, _repo: string, ref: string): Promise<Replaced> {
    await this.enter('replaced');
    const name = ref.replace('refs/heads/', '');
    return structuredClone({ remoteSha: 'c'.repeat(40), commits: [], integrated: true, previous: true, sha: 'a'.repeat(40), added: [], destination: `origin/${name}`, warning: null, you: 'anna@example.com', ...this.replacedBy.get(ref), total: { added: 0, replaced: 0, lost: 0, unsent: 1, ...this.replacedBy.get(ref)?.total } });
  }
  /** Risposte di run e groupRun ancora aperte: ognuna occupa una connessione. */
  open = 0;
  private async until<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return work;
    return Promise.race([work, new Promise<never>((_, no) => { const stop = () => no(new DOMException('Annullata', 'AbortError')); if (signal.aborted) stop(); else signal.addEventListener('abort', stop); })]);
  }
  async *run(ws: string, repo: string, operation: Operation, signal?: AbortSignal): AsyncGenerator<JobLine, void, undefined> {
    this.operations.push(structuredClone({ repo, operation }));
    await this.enter(`op:${operation.op}`);
    this.known(ws, repo);
    const id = `op-${this.operations.length}`;
    const { output = '', ...planned } = this.ends.get(operation.op) ?? {};
    const job: JobInfo = { id, kind: operation.op, repos: [repo], started: Date.now(), output };
    this.jobList.push(job);
    const stop = new Promise<End>((ok) => { this.cancels.set(id, () => ok({ ok: false, code: 'cancelled', message: 'Operazione annullata' })); });
    // Come sul server, il lavoro non dipende da chi ne legge la risposta.
    const working = (async () => {
      const end: End = await Promise.race([stop, (async () => { await this.gates.get(`end:${operation.op}`); return { ok: true, message: 'Fatto', ...planned }; })()]);
      if (end.ok) this.effect(repo, operation);
      const index = ['stage', 'unstage', 'hunk'].includes(operation.op);
      if (index) this.jobList = this.jobList.filter((j) => j !== job); else { job.ended = Date.now(); job.outcome = end; }
      return end;
    })();
    this.open++;
    try {
      yield { type: 'start', job: id };
      if (output) yield { type: 'output', text: output };
      if (this.cutRun) throw new ApiError('GitWorkspaces non risponde', 0);
      yield { type: 'end', ...await this.until(working, signal) };
    } finally { this.open--; }
  }
  async jobs(ws: string) { await this.enter(`jobs:${ws}`); return structuredClone(this.jobList); }
  /** Operazioni che si fermano solo di forza, come quelle con un hook che sta finendo. */
  stubborn = new Set<Operation['op']>();
  async cancel(job: string, force = false) {
    await this.enter('cancel');
    const found = this.jobList.find((j) => j.id === job && j.ended === undefined);
    const cancelled = found !== undefined;
    if (found) found.stopping ??= Date.now();
    if (cancelled && (force || !this.stubborn.has(found.kind as Operation['op']))) this.cancels.get(job)?.();
    return { cancelled };
  }
  async groupPreview(ws: string, action: GroupAction, targets: GroupTarget[], signal?: AbortSignal) {
    this.previews.push(structuredClone({ action, targets }));
    await this.enter(`preview:${action}`, signal);
    this.accept(ws, targets);
    const asked = (row: GroupRow) => targets.some((t) => t.repo === row.target.repo && (t.ref === null || t.ref === row.target.ref));
    return structuredClone(this.groupRows.filter((row) => !targets.length || asked(row)));
  }
  async *groupRun(ws: string, action: GroupAction, targets: GroupTarget[], signal?: AbortSignal): AsyncGenerator<GroupLine, void, undefined> {
    this.runs.push(structuredClone({ action, targets }));
    await this.enter(`run:${action}`);
    this.accept(ws, targets);
    if (!targets.length) throw new ApiError('Seleziona almeno una riga', 400, 'invalid');
    if (action !== 'fetch' && targets.some((t) => t.ref === null || t.sha === null || t.destination === undefined || t.warning === undefined)) {
      throw new ApiError('Indica la destinazione e l\'avviso mostrati nell\'anteprima', 400, 'invalid');
    }
    const id = `job-${this.runs.length}`;
    const job: JobInfo & { results: GroupResult[] } = { id, kind: `group-${action}`, repos: targets.map((t) => t.repo), started: Date.now(), targets, results: [] };
    this.jobList.push(job);
    let stopped = false;
    let wake = () => {};
    const stop = new Promise<void>((ok) => { this.cancels.set(id, () => { stopped = true; ok(); }); });
    // Come sul server, il lavoro non dipende da chi ne legge la risposta.
    const working = (async () => {
      for (const target of structuredClone(targets)) {
        await Promise.race([this.gates.get(`result:${target.repo}`), stop]);
        job.results.push({ target, ...(stopped ? { ok: false, code: 'cancelled' as const, message: 'Operazione annullata' } : this.outcomes.get(target.repo) ?? { ok: true, message: 'Fatto' }) });
        wake();
      }
      job.ended = Date.now();
      wake();
    })();
    this.open++;
    try {
    yield { type: 'start', job: id };
    for (let n = 0; ; n++) {
      if (n === this.cutAfter) throw new ApiError('GitWorkspaces non risponde', 0);
      while (job.results.length <= n && job.ended === undefined) await this.until(new Promise<void>((ok) => { wake = ok; }), signal);
      if (job.results.length <= n) break;
      yield structuredClone(job.results[n]!);
    }
    await working;
    } finally { this.open--; }
  }
  // Come parseGroup e groupRepos sul server.
  private accept(ws: string, targets: GroupTarget[]): void {
    if (targets.some((t) => t.ref !== null && !t.ref.startsWith('refs/heads/'))) throw new ApiError('Un branch dell\'elenco non è valido', 400, 'invalid');
    if (targets.some((t) => !this.reposBy.get(ws)?.some((r) => r.id === t.repo))) throw new ApiError('Un repository indicato non fa parte del workspace', 400, 'invalid');
  }
  async ui() { await this.enter('ui'); return structuredClone(this.saved); }
  async saveUi(change: UiChange) {
    await this.enter('saveUi');
    this.uiChanges.push(structuredClone(change));
    const { workspaces, drafts, ...general } = structuredClone(change);
    this.saved = { ...this.saved, ...general, ...(drafts ? { drafts: mergeDrafts(this.saved['drafts'], drafts) } : {}), ...(workspaces ? { workspaces: { ...this.saved['workspaces'] as object, ...workspaces } } : {}) };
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
