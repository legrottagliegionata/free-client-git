import { computed, DestroyRef, inject, Service, signal } from '@angular/core';
import type { RepoId, RepoInfo, RepoStatus, ServerEvent, Ticket, Workspace } from '../../../../shared/api';
import { Api, ApiError } from './api';
import { keepPresence } from './presence';
import { totalsOf, type RepoFilter, type Totals } from './repos';
import { EMPTY_UI, parseUi, uiChange, type Tab, type UiState, type WorkspaceUi } from './ui-state';
import { assignColors } from './workspace-mark';
import type { Layout } from './ui-state';

const SAVE_UI_MS = 400;
const POLL_MS = 30_000;
const CHANGED_MS = 150;
const RELOAD_MS = 50;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
// Il server manda "alive" ogni 20 s: dopo due mancati la connessione è persa anche se nessuno l'ha chiusa.
const SILENCE_MS = 45_000;
// Oltre questa età si rileggono l'elenco dei repository, che nessun evento segnala, e lo stato dei workspace non attivi.
// Un po' meno di due giri di POLL_MS, altrimenti ne servirebbero tre.
const OLD_MS = 55_000;
/** Oltre questo numero di repository cambiati insieme conviene una lettura unica. */
const FEW = 5;

/** Ciò che si sa di un workspace. Ogni risposta finisce qui sotto il proprio workspace: una in ritardo non può toccare quello attivo. */
interface Data {
  repos: readonly RepoInfo[] | null;            // null: elenco non ancora letto
  status: ReadonlyMap<RepoId, RepoStatus>;
  tickets: Ticket[] | null;
  automatic: ReadonlyMap<RepoId, string | null>; // branch di integrazione letto quando non c'era una scelta manuale
}
interface Reading { repos: boolean; status: boolean }

const NO_DATA: Data = { repos: null, status: new Map(), tickets: null, automatic: new Map() };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Le parti della configurazione da cui dipendono elenco e stato dei repository. */
const reading = (ws: Workspace) => [ws.roots, ws.excluded, ws.extra, ws.integration];

/** Motivo con cui si chiude la connessione agli eventi quando la finestra non si vede. */
const HIDDEN = Symbol('finestra nascosta');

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

  /** Build del server a cui si è collegati; null se non la dice. */
  readonly build = signal<string | null>(null);

  readonly workspaces = computed(() => this.config() ?? []);
  readonly colors = computed(() => this.ui().colors);
  /** Misure scelte per i riquadri della tab di un repository. */
  readonly layout = computed(() => this.ui().layout);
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

  private present = false;
  private listening = false;
  private connection: AbortController | null = null;
  private missed = false;                         // eventi persi: alla riconnessione si rilegge tutto
  private outage = false;                         // l'avviso mostrato dipende dal server che non risponde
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
      if (!this.present) { this.present = true; keepPresence(this.api, this.life.signal); }
      const [saved, list] = await Promise.all([this.api.ui(), this.api.workspaces()]);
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

  setLayout(change: Partial<Layout>): void {
    this.ui.update((ui) => ({ ...ui, layout: { ...ui.layout, ...change } }));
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
      this.warn('Preferito non salvato.', error);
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
      this.warn('Ordine non salvato.', error);
      this.reload();
    }
  }

  /** Il branch che il server userebbe senza scelta manuale: null se non ce n'è, undefined se non si sa. */
  automaticIntegration(repo: RepoId): string | null | undefined { return this.current().automatic.get(repo); }

  private manualIntegration(ws: string, id: RepoId): string | undefined {
    const path = this.data().get(ws)?.repos?.find((r) => r.id === id)?.path;
    return path === undefined ? undefined : this.workspaces().find((w) => w.id === ws)?.integration[path];
  }

  private applyConfig(list: readonly Workspace[]): void {
    if (!list.some((w) => w.id === this.selected())) this.choose(list[0]?.id ?? null);
    this.color(list);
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

  private color(list: readonly Workspace[]): void {
    const before = this.ui().colors;
    const colors = assignColors(before, list.map((w) => w.id));
    if (colors.size === before.size && [...colors].every(([id, color]) => before.get(id) === color)) return;
    this.ui.update((ui) => ({ ...ui, colors }));
    this.colorsUnsaved = true;
    this.scheduleSave();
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

  /** Cresce a ogni lettura dello stato di un repository, anche se non è cambiato nulla: chi ne mostra il contenuto lo rilegge. */
  readingsOf(repo: RepoId): number { return this.readings().get(repo) ?? 0; }
  private readonly readings = signal<ReadonlyMap<RepoId, number>>(new Map());

  private readonly stale = new Map<string, Reading>();
  private readonly listedAt = new Map<string, number>(); // ultima lettura dell'elenco
  private readonly readAt = new Map<string, number>();   // ultima lettura completa dello stato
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
      const list = what.repos || !this.data().get(ws)?.repos;
      if (list) await this.readList(ws, signal);
      // Un repository nuovo non ha ancora uno stato, neanche quando si era chiesto solo l'elenco.
      const { repos, status } = this.data().get(ws) ?? NO_DATA;
      if (what.status || repos?.some((r) => !status.has(r.id))) {
        const failing = await this.readStatus(ws, undefined, signal);
        this.readAt.set(ws, Date.now());
        if (failing && !list) await this.readList(ws, signal);
      }
      this.stale.delete(ws);
    } catch (error) {
      if (signal.aborted) return;
      this.stale.delete(ws);
      if (isActive()) this.report(error);
    } finally {
      if (!signal.aborted) this.refreshing.set(false);
    }
  }

  private async readList(ws: string, signal: AbortSignal): Promise<void> {
    const repos = await this.api.repos(ws, signal);
    signal.throwIfAborted();
    this.applyRepos(ws, repos);
    this.listedAt.set(ws, Date.now());
  }

  /** Vero se un repository ha cominciato a dare errore: di solito la sua cartella non c'è più, e l'elenco va riletto. */
  private async readStatus(ws: string, repo: RepoId | undefined, signal: AbortSignal): Promise<boolean> {
    const turn = ++this.turn;
    const before = this.config();
    let failing = false;
    for await (const line of this.api.status(ws, repo, signal)) {
      signal.throwIfAborted();
      const key = `${ws} ${line.id}`;
      // Una lettura lunga può consegnare una riga più vecchia di quella già letta da una richiesta partita dopo.
      if (turn < (this.appliedTurn.get(key) ?? 0)) continue;
      this.appliedTurn.set(key, turn);
      this.readings.update((all) => new Map(all).set(line.id, (all.get(line.id) ?? 0) + 1));
      const old = this.data().get(ws)?.status.get(line.id);
      if (line.error !== undefined && old?.error === undefined) failing = true;
      if (line.error === undefined && before === this.config() && this.manualIntegration(ws, line.id) === undefined
        && this.data().get(ws)?.automatic.get(line.id) !== line.integration) {
        this.patch(ws, (d) => ({ automatic: new Map(d.automatic).set(line.id, line.integration) }));
      }
      // Una riga uguale resta lo stesso oggetto: chi la mostra non si ridisegna.
      if (!same(old, line)) this.patch(ws, (d) => ({ status: new Map(d.status).set(line.id, line) }));
    }
    return failing;
  }

  private async readSome(ws: string, ids: readonly RepoId[]): Promise<void> {
    if (ids.length > FEW) {
      this.mark(ws, { repos: false, status: true });
      return this.restart();
    }
    const { signal } = this.life;
    try {
      const failing = await Promise.all(ids.map((id) => this.readStatus(ws, id, signal)));
      if (failing.includes(true)) await this.readList(ws, signal);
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
    if (error instanceof ApiError && error.status === 0) return;
    this.warn('', error);
  }

  private warn(what: string, error: unknown): void {
    if (this.api.expired()) return;
    this.notice.set(`${what} ${message(error)}`.trim());
    this.outage = error instanceof ApiError && error.status === 0;
  }

  // --- Eventi del server e finestra

  private async listen(): Promise<void> {
    let delay = FIRST_RETRY_MS;
    const pause = (ms?: number) => new Promise<void>((ok) => {
      const timer = ms === undefined ? undefined : setTimeout(ok, ms);
      this.wake = () => { clearTimeout(timer); ok(); };
    });
    while (!this.life.signal.aborted && !this.api.expired()) {
      // Il browser ammette poche connessioni per indirizzo, contando tutte le finestre: chi non si vede lascia la sua.
      if (document.hidden) { this.missed = true; await pause(); continue; }
      const connection = this.connection = new AbortController();
      const stop = () => connection.abort();
      this.life.signal.addEventListener('abort', stop);
      let silence = setTimeout(stop, SILENCE_MS);
      try {
        for await (const event of this.api.events(connection.signal)) {
          clearTimeout(silence);
          silence = setTimeout(stop, SILENCE_MS);
          delay = FIRST_RETRY_MS;
          if (this.missed) this.catchUp();
          this.receive(event);
        }
      } catch { /* si riprova sotto */ } finally {
        clearTimeout(silence);
        this.life.signal.removeEventListener('abort', stop);
      }
      if (this.life.signal.aborted || this.api.expired()) return;
      this.missed = true;
      if (connection.signal.reason === HIDDEN) continue;
      this.offline.set(true);
      await pause(delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  /** La connessione è tornata: gli eventi persi nel frattempo no, quindi si rilegge tutto. */
  private catchUp(): void {
    this.missed = false;
    this.offline.set(false);
    if (this.outage) { this.outage = false; this.notice.set(null); }
    for (const { id } of this.workspaces()) this.mark(id, { repos: true, status: true });
    this.reload();
    if (this.unsaved.size || this.generalUnsaved || this.colorsUnsaved) this.scheduleSave();
  }

  private receive(event: ServerEvent): void {
    if (event.type === 'alive') this.build.set(event.build ?? null);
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
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.connection?.abort(HIDDEN);
      else this.wake(); // riapre la connessione, e con quella si rilegge tutto
    }, { signal });
    window.addEventListener('focus', () => this.foreground(), { signal });
    window.addEventListener('pagehide', () => this.flushUi(), { signal });
  }

  private readonly old = (at: ReadonlyMap<string, number>, ws: string) => Date.now() - (at.get(ws) ?? 0) > OLD_MS;

  private poll(): void {
    const ws = this.selected();
    if (ws === null || document.hidden || this.offline() || this.refreshing() || this.api.expired()) return;
    const tab = this.activeTab();
    const list = this.old(this.listedAt, ws);
    if (tab !== 'overview') void this.readSome(ws, [tab]);
    if (tab !== 'overview' && !list) return;
    this.mark(ws, { repos: list, status: tab === 'overview' });
    void this.restart();
  }

  /** Il fuoco torna a una finestra rimasta visibile: le modifiche ai file non danno eventi, quindi si rilegge. */
  private foreground(): void {
    const now = Date.now();
    if (this.offline()) { this.wake(); return; }
    if (document.hidden || this.missed || this.api.expired() || now - this.foregroundAt < 1_000) return;
    this.foregroundAt = now;
    for (const { id } of this.workspaces()) {
      const status = id === this.selected() || this.old(this.readAt, id);
      const repos = this.old(this.listedAt, id);
      if (status || repos) this.mark(id, { repos, status });
    }
    void this.restart();
  }

  // --- Salvataggio dell'interfaccia

  private saveFailed = false;
  private unsaved = new Set<string>();
  private generalUnsaved = false;
  private colorsUnsaved = false;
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
    const [workspaces, general, colors] = [this.unsaved, this.generalUnsaved, this.colorsUnsaved];
    if (!workspaces.size && !general && !colors) return;
    this.unsaved = new Set();
    this.generalUnsaved = this.colorsUnsaved = false;
    try {
      await this.api.saveUi(uiChange(this.ui(), workspaces, general, colors));
      this.saveFailed = false;
    } catch (error) {
      // Resta da salvare: si riprova al prossimo cambiamento o quando il server torna.
      for (const id of workspaces) this.unsaved.add(id);
      this.generalUnsaved ||= general;
      this.colorsUnsaved ||= colors;
      if (!this.saveFailed) this.warn('Le tab e i filtri non si riescono a salvare.', error);
      this.saveFailed = true;
    }
  }

  private flushUi(): void {
    if (!this.unsaved.size && !this.generalUnsaved && !this.colorsUnsaved) return;
    clearTimeout(this.saveTimer);
    this.api.saveUi(uiChange(this.ui(), this.unsaved, this.generalUnsaved, this.colorsUnsaved), true).catch(() => {});
  }
}
