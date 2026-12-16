import { computed, DestroyRef, inject, Service, signal } from '@angular/core';
import type { RepoId, RepoInfo, RepoStatus, ServerEvent, Ticket, Workspace } from '../../../../shared/api';
import { Api, ApiError } from './api';
import { totalsOf, type RepoFilter, type Totals } from './repos';
import { EMPTY_UI, mergeUi, parseUi, type Tab, type UiState, type WorkspaceUi } from './ui-state';

const SAVE_UI_MS = 400;
const POLL_MS = 30_000;
const CHANGED_MS = 150;
const RELOAD_MS = 50;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
// Il server manda "alive" ogni 20 s: dopo due mancati la connessione è persa anche se nessuno l'ha chiusa.
const SILENCE_MS = 45_000;
// Tornando in primo piano si rilegge subito lo stato del workspace attivo; il resto solo se è più vecchio di così.
const OLD_MS = 60_000;
/** Oltre questo numero di repository cambiati insieme conviene una lettura unica. */
const FEW = 5;

/** Ciò che si sa di un workspace. Ogni risposta finisce qui sotto il proprio workspace: una in ritardo non può toccare quello attivo. */
interface Data {
  repos: readonly RepoInfo[] | null;            // null: elenco non ancora letto
  status: ReadonlyMap<RepoId, RepoStatus>;
  tickets: Ticket[] | null;
}
interface Reading { repos: boolean; status: boolean }

const NO_DATA: Data = { repos: null, status: new Map(), tickets: null };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Le parti della configurazione da cui dipendono elenco e stato dei repository. */
const reading = (ws: Workspace) => [ws.roots, ws.excluded, ws.extra, ws.integration];

@Service()
export class Store {
  private readonly api = inject(Api);
  private readonly life = new AbortController();

  private readonly config = signal<readonly Workspace[] | null>(null);
  private readonly selected = signal<string | null>(null);
  private readonly data = signal<ReadonlyMap<string, Data>>(new Map());
  private readonly ui = signal<UiState>(parseUi(null));
  private readonly current = computed(() => this.data().get(this.selected() ?? '') ?? NO_DATA);
  private readonly view = computed(() => this.ui().workspaces.get(this.selected() ?? '') ?? EMPTY_UI);

  readonly ready = computed(() => this.config() !== null);
  /** Perché l'avvio non è riuscito. */
  readonly failure = signal<string | null>(null);
  /** Errore da mostrare senza interrompere il lavoro. */
  readonly notice = signal<string | null>(null);
  readonly offline = signal(false);
  /** Lettura del workspace attivo in corso. */
  readonly refreshing = signal(false);

  readonly workspaces = computed(() => this.config() ?? []);
  readonly active = computed(() => this.workspaces().find((w) => w.id === this.selected()) ?? null);
  /** Falso finché l'elenco dei repository del workspace attivo non è arrivato. */
  readonly loaded = computed(() => this.current().repos !== null);
  readonly repos = computed(() => this.current().repos ?? []);
  readonly status = computed(() => this.current().status);
  readonly tickets = computed(() => this.current().tickets);
  readonly totals = computed<ReadonlyMap<string, Totals>>(() => new Map([...this.data()].map(([id, d]) => [id, totalsOf(d.repos ?? [], d.status)])));

  // Le tab di repository spariti non si vedono, ma si tolgono dal salvataggio solo alla prossima modifica: un disco scollegato può tornare.
  readonly tabs = computed<readonly RepoId[]>(() => {
    const present = new Set(this.repos().map((r) => r.id));
    return this.view().tabs.filter((id) => present.has(id));
  });
  readonly activeTab = computed<Tab>(() => {
    const { active } = this.view();
    return !this.loaded() || this.tabs().includes(active) ? active : 'overview';
  });
  readonly query = computed(() => this.view().query);
  readonly filter = computed(() => this.view().filter);
  readonly sidebar = computed(() => this.ui().sidebar);

  private listening = false;
  private wake = () => {};
  private foregroundAt = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => { this.life.abort(); this.round?.abort(); this.ticketRound?.abort(); this.wake(); });
  }

  async start(): Promise<void> {
    this.failure.set(null);
    try {
      await this.api.openSession();
      if (this.api.expired()) return;
      const [saved, list] = await Promise.all([this.api.ui(), this.api.workspaces()]);
      this.savedUi = saved;
      this.ui.set(parseUi(saved));
      this.selected.set(this.ui().active);
      this.applyConfig(list);
    } catch (error) {
      if (!this.api.expired()) this.failure.set(message(error));
      return;
    }
    void this.restart();
    if (this.listening) return;
    this.listening = true;
    void this.listen();
    this.watchWindow();
  }

  // --- Workspace e tab

  selectWorkspace(id: string): void {
    if (id === this.selected() || !this.workspaces().some((w) => w.id === id)) return;
    this.ticketRound?.abort();
    this.choose(id);
    this.mark(id, { repos: false, status: true });
    void this.restart();
  }

  private choose(id: string | null): void {
    this.selected.set(id);
    if (id === null || this.ui().active === id) return;
    this.ui.update((ui) => ({ ...ui, active: id }));
    this.saveGeneral();
  }

  openRepo(id: RepoId): void {
    const tabs = this.tabs();
    this.patchView({ tabs: tabs.includes(id) ? tabs : [...tabs, id], active: id });
  }

  closeTab(id: RepoId): void {
    const tabs = this.tabs();
    const at = tabs.indexOf(id);
    if (at < 0) return;
    const rest = tabs.filter((t) => t !== id);
    const active = this.activeTab();
    this.patchView({ tabs: rest, active: active === id ? rest[Math.min(at, rest.length - 1)] ?? 'overview' : active });
  }

  activate(tab: Tab): void {
    if (tab === 'overview' || this.tabs().includes(tab)) this.patchView({ active: tab });
  }

  moveTab(id: RepoId, to: number): void {
    const rest = this.tabs().filter((t) => t !== id);
    if (rest.length === this.tabs().length || to < 0 || to > rest.length) return;
    this.patchView({ tabs: rest.toSpliced(to, 0, id) });
  }

  setQuery(query: string): void { this.patchView({ query }); }
  setFilter(filter: RepoFilter | null): void { this.patchView({ filter }); }
  graphRef(repo: RepoId): string | null { return this.view().graph[repo] ?? null; }
  setGraphRef(repo: RepoId, ref: string | null): void {
    const { [repo]: _, ...others } = this.view().graph;
    this.patchView({ graph: ref === null ? others : { ...others, [repo]: ref } });
  }
  setSidebar(open: boolean): void {
    this.ui.update((ui) => ({ ...ui, sidebar: open }));
    this.saveGeneral();
  }

  // --- Configurazione

  /** Applica una modifica alla configurazione appena riletta: il salvataggio sostituisce l'intero elenco, e un'altra finestra può averlo cambiato. */
  updateWorkspaces(change: (fresh: Workspace[]) => Workspace[]): Promise<void> {
    const done = this.writing.then(async () => {
      const saved = await this.api.saveWorkspaces(change(await this.api.workspaces()));
      this.applyConfig(saved);
      this.reload();
    });
    this.writing = done.catch(() => {});
    return done;
  }
  private writing: Promise<void> = Promise.resolve();

  async toggleFavorite(repo: RepoInfo): Promise<void> {
    const ws = this.selected();
    if (ws === null) return;
    const favorite = !repo.favorite;
    const show = (value: boolean) => this.patch(ws, (d) => ({ repos: d.repos?.map((r) => (r.id === repo.id ? { ...r, favorite: value } : r)) ?? null }));
    show(favorite);
    try {
      await this.updateWorkspaces((fresh) => fresh.map((w) => {
        if (w.id !== ws) return w;
        const others = w.favorites.filter((path) => path !== repo.path);
        return { ...w, favorites: favorite ? [...others, repo.path] : others };
      }));
    } catch (error) {
      show(!favorite);
      this.notice.set(`Preferito non salvato. ${message(error)}`);
    }
  }

  /** Sposta un workspace prima di un altro; null lo porta in fondo. */
  async moveWorkspace(id: string, before: string | null): Promise<void> {
    const move = (list: readonly Workspace[]) => {
      const moved = list.find((w) => w.id === id);
      const rest = list.filter((w) => w.id !== id);
      const at = before === null ? -1 : rest.findIndex((w) => w.id === before);
      return moved ? rest.toSpliced(at < 0 ? rest.length : at, 0, moved) : rest;
    };
    if (id === before) return;
    this.config.update((list) => list && move(list));
    try { await this.updateWorkspaces(move); } catch (error) {
      this.notice.set(`Ordine non salvato. ${message(error)}`);
      this.reload();
    }
  }

  private applyConfig(list: readonly Workspace[]): void {
    if (!list.some((w) => w.id === this.selected())) this.choose(list[0]?.id ?? null);
    const before = this.config();
    if (same(before, list)) return;
    this.config.set(list);
    for (const ws of list) {
      const old = before?.find((w) => w.id === ws.id);
      if (!old || !same(reading(old), reading(ws))) this.mark(ws.id, { repos: true, status: true });
    }
    const known = new Set(list.map((w) => w.id));
    this.data.update((data) => new Map([...data].filter(([id]) => known.has(id))));
    for (const id of this.stale.keys()) if (!known.has(id)) this.stale.delete(id);
  }

  /** Rilegge la configurazione e gli elenchi: dopo un salvataggio il server osserva di nuovo solo i workspace che gli vengono chiesti. */
  private reload(): void {
    clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(async () => {
      if (this.life.signal.aborted) return;
      try { this.applyConfig(await this.api.workspaces()); } catch (error) { this.report(error); return; }
      for (const { id } of this.workspaces()) this.mark(id, { repos: true, status: false });
      void this.restart();
    }, RELOAD_MS);
  }
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;

  // --- Letture

  /** Rilegge i repository indicati del workspace attivo; senza elenco, tutto. */
  async refresh(ids?: RepoId[]): Promise<void> {
    const ws = this.selected();
    if (ws === null) return;
    if (ids) return this.readSome(ws, ids);
    for (const { id } of this.workspaces()) this.mark(id, { repos: true, status: true });
    return this.restart();
  }

  async loadTickets(): Promise<void> {
    const ws = this.selected();
    if (ws === null) return;
    this.ticketRound?.abort();
    const { signal } = this.ticketRound = new AbortController();
    try {
      const tickets = await this.api.tickets(ws, signal);
      if (!signal.aborted) this.patch(ws, () => ({ tickets }));
    } catch (error) { if (!signal.aborted) this.report(error); }
  }
  private ticketRound: AbortController | null = null;

  private readonly stale = new Map<string, Reading>();
  private readonly readAt = new Map<string, number>();
  private round: AbortController | null = null;
  private turn = 0;
  private readonly appliedTurn = new Map<string, number>();

  private mark(ws: string, what: Reading): void {
    const old = this.stale.get(ws);
    this.stale.set(ws, { repos: what.repos || (old?.repos ?? false), status: what.status || (old?.status ?? false) });
  }

  /** Annulla le letture in corso e riparte da ciò che è da rileggere. Si risolve quando il workspace attivo è aggiornato. */
  private restart(): Promise<void> {
    this.round?.abort();
    const { signal } = this.round = new AbortController();
    const first = this.selected();
    const main = this.readStale(first, signal);
    // Gli altri workspace servono solo per i totali: uno alla volta e dopo quello attivo.
    void main.then(async () => {
      for (const { id } of this.workspaces()) if (id !== first && !signal.aborted) await this.readStale(id, signal);
    });
    return main;
  }

  private async readStale(ws: string | null, signal: AbortSignal): Promise<void> {
    const what = ws === null ? undefined : this.stale.get(ws);
    if (ws === null || !what) return;
    const isActive = () => ws === this.selected();
    if (isActive()) this.refreshing.set(true);
    try {
      if (what.repos || !this.data().get(ws)?.repos) {
        const repos = await this.api.repos(ws, signal);
        signal.throwIfAborted();
        this.applyRepos(ws, repos);
      }
      // Un repository nuovo non ha ancora uno stato, neanche quando si era chiesto solo l'elenco.
      const { repos, status } = this.data().get(ws) ?? NO_DATA;
      if (what.status || repos?.some((r) => !status.has(r.id))) await this.readStatus(ws, undefined, signal);
      this.readAt.set(ws, Date.now());
      this.stale.delete(ws);
    } catch (error) {
      if (signal.aborted) return;
      this.stale.delete(ws);
      if (isActive()) this.report(error);
    } finally {
      if (!signal.aborted) this.refreshing.set(false);
    }
  }

  private async readStatus(ws: string, repo: RepoId | undefined, signal: AbortSignal): Promise<void> {
    const turn = ++this.turn;
    for await (const line of this.api.status(ws, repo, signal)) {
      signal.throwIfAborted();
      const key = `${ws} ${line.id}`;
      // Una lettura lunga può consegnare una riga più vecchia di quella già letta da una richiesta partita dopo.
      if (turn < (this.appliedTurn.get(key) ?? 0)) continue;
      this.appliedTurn.set(key, turn);
      // Una riga uguale resta lo stesso oggetto: chi la mostra non si ridisegna.
      if (!same(this.data().get(ws)?.status.get(line.id), line)) this.patch(ws, (d) => ({ status: new Map(d.status).set(line.id, line) }));
    }
  }

  private async readSome(ws: string, ids: readonly RepoId[]): Promise<void> {
    if (ids.length > FEW) {
      this.mark(ws, { repos: false, status: true });
      return this.restart();
    }
    const { signal } = this.life;
    try {
      await Promise.all(ids.map((id) => this.readStatus(ws, id, signal)));
    } catch (error) {
      if (signal.aborted) return;
      // Repository sparito: l'elenco è cambiato.
      if (error instanceof ApiError && error.status === 404) { this.mark(ws, { repos: true, status: false }); return this.restart(); }
      if (ws === this.selected()) this.report(error);
    }
  }

  private applyRepos(ws: string, list: readonly RepoInfo[]): void {
    const before = this.data().get(ws);
    const next = list.map((repo) => before?.repos?.find((old) => old.id === repo.id && same(old, repo)) ?? repo);
    if (before?.repos?.length === next.length && next.every((repo, n) => repo === before.repos![n])) return;
    const present = new Set(next.map((r) => r.id));
    this.patch(ws, (d) => ({
      repos: next,
      status: [...d.status.keys()].every((id) => present.has(id)) ? d.status : new Map([...d.status].filter(([id]) => present.has(id))),
    }));
  }

  private patch(ws: string, change: (data: Data) => Partial<Data>): void {
    this.data.update((all) => {
      const old = all.get(ws) ?? NO_DATA;
      return new Map(all).set(ws, { ...old, ...change(old) });
    });
  }

  /** Se il server non risponde lo dice già l'avviso di connessione; se la sessione è scaduta c'è la sua schermata. */
  private report(error: unknown): void {
    if (this.api.expired() || (error instanceof ApiError && error.status === 0)) return;
    this.notice.set(message(error));
  }

  // --- Eventi del server e finestra

  private async listen(): Promise<void> {
    let delay = FIRST_RETRY_MS;
    while (!this.life.signal.aborted && !this.api.expired()) {
      const connection = new AbortController();
      const stop = () => connection.abort();
      this.life.signal.addEventListener('abort', stop);
      let silence = setTimeout(stop, SILENCE_MS);
      try {
        for await (const event of this.api.events(connection.signal)) {
          clearTimeout(silence);
          silence = setTimeout(stop, SILENCE_MS);
          delay = FIRST_RETRY_MS;
          if (this.offline()) this.reconnected();
          this.receive(event);
        }
      } catch { /* si riprova sotto */ } finally {
        clearTimeout(silence);
        this.life.signal.removeEventListener('abort', stop);
      }
      if (this.life.signal.aborted || this.api.expired()) return;
      this.offline.set(true);
      await new Promise<void>((ok) => { const timer = setTimeout(ok, delay); this.wake = () => { clearTimeout(timer); ok(); }; });
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  private reconnected(): void {
    this.offline.set(false);
    // Gli eventi persi nel frattempo non tornano.
    for (const { id } of this.workspaces()) this.mark(id, { repos: true, status: true });
    this.reload();
    if (this.unsaved.size || this.generalUnsaved) this.scheduleSave();
  }

  private receive(event: ServerEvent): void {
    if (event.type === 'workspaces') this.reload();
    if (event.type !== 'changed') return;
    this.changed.add(event.repo);
    this.changedTimer ??= setTimeout(() => {
      this.changedTimer = undefined;
      const ids = [...this.changed];
      this.changed.clear();
      for (const [ws, { repos }] of this.data()) {
        const here = ids.filter((id) => repos?.some((r) => r.id === id));
        if (here.length) void this.readSome(ws, here);
      }
    }, CHANGED_MS);
  }
  private readonly changed = new Set<RepoId>();
  private changedTimer: ReturnType<typeof setTimeout> | undefined;

  private watchWindow(): void {
    const { signal } = this.life;
    const poll = setInterval(() => this.poll(), POLL_MS);
    signal.addEventListener('abort', () => clearInterval(poll));
    const foreground = () => { if (document.visibilityState === 'visible' && !this.api.expired()) this.foreground(); };
    document.addEventListener('visibilitychange', foreground, { signal });
    window.addEventListener('focus', foreground, { signal });
    window.addEventListener('pagehide', () => this.flushUi(), { signal });
  }

  private poll(): void {
    const ws = this.selected();
    if (ws === null || document.visibilityState !== 'visible' || this.offline() || this.refreshing() || this.api.expired()) return;
    const tab = this.activeTab();
    if (tab !== 'overview') { void this.readSome(ws, [tab]); return; }
    this.mark(ws, { repos: false, status: true });
    void this.restart();
  }

  private foreground(): void {
    const now = Date.now();
    // La finestra che torna visibile riceve di solito anche il fuoco.
    if (now - this.foregroundAt < 1_000) return;
    this.foregroundAt = now;
    if (this.offline()) { this.wake(); return; }
    for (const { id } of this.workspaces()) {
      const old = now - (this.readAt.get(id) ?? 0) > OLD_MS;
      if (id === this.selected()) this.mark(id, { repos: old, status: true });
      else if (old) this.mark(id, { repos: true, status: true });
    }
    void this.restart();
  }

  // --- Salvataggio dell'interfaccia

  private savedUi: unknown = null;
  private unsaved = new Set<string>();
  private generalUnsaved = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<void> = Promise.resolve();

  private patchView(change: Partial<WorkspaceUi>): void {
    const ws = this.selected();
    if (ws === null) return;
    this.ui.update((ui) => ({ ...ui, workspaces: new Map(ui.workspaces).set(ws, { ...this.view(), ...change }) }));
    this.unsaved.add(ws);
    this.scheduleSave();
  }

  private saveGeneral(): void {
    this.generalUnsaved = true;
    this.scheduleSave();
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saving = this.saving.then(() => this.saveUi()); }, SAVE_UI_MS);
  }

  private async saveUi(): Promise<void> {
    const [workspaces, general] = [this.unsaved, this.generalUnsaved];
    if (!workspaces.size && !general) return;
    this.unsaved = new Set();
    this.generalUnsaved = false;
    try {
      this.savedUi = mergeUi(await this.api.ui(), this.ui(), workspaces, general);
      await this.api.saveUi(this.savedUi as Record<string, unknown>);
    } catch {
      // Resta da salvare: si riprova al prossimo cambiamento o quando il server torna.
      for (const id of workspaces) this.unsaved.add(id);
      this.generalUnsaved ||= general;
    }
  }

  /** La finestra si chiude: non c'è tempo per rileggere, si parte dall'ultimo contenuto noto. */
  private flushUi(): void {
    if (!this.unsaved.size && !this.generalUnsaved) return;
    clearTimeout(this.saveTimer);
    this.api.saveUi(mergeUi(this.savedUi, this.ui(), this.unsaved, this.generalUnsaved), true).catch(() => {});
  }
}
