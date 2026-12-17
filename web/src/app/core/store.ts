import { computed, DestroyRef, inject, Service, signal } from '@angular/core';
import type { ChangeKind, RepoId, RepoInfo, RepoStatus, ServerEvent, Ticket, Workspace } from '../../../../shared/api';
import { both, touchesBranches, touchesFiles, touchesHistory } from '../../../../shared/change';
import { Api, ApiError } from './api';
import { keepPresence } from './presence';
import { totalsOf, type RepoFilter, type Totals } from './repos';
import { EMPTY_UI, parseUi, uiChange, type OverviewView, type Tab, type UiState, type WorkspaceUi } from './ui-state';
import { assignColors } from './workspace-mark';
import type { Layout } from './ui-state';

const SAVE_UI_MS = 400;
const POLL_MS = 30_000;
const CHANGED_MS = 150;
const RELOAD_MS = 50;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
// Un riavvio dura pochi secondi: dopo questi il server è stato chiuso, e tocca all'utente riaprirlo.
const UNREACHABLE_MS = 30_000;
// Il server manda "alive" ogni 20 s: dopo due mancati la connessione è persa anche se nessuno l'ha chiusa.
const SILENCE_MS = 45_000;
// Oltre questa età si rileggono l'elenco dei repository, che nessun evento segnala, e lo stato dei workspace non attivi.
// Un po' meno di due giri di POLL_MS, altrimenti ne servirebbero tre.
const OLD_MS = 55_000;
/** Tra due letture dell'elenco dei repository chieste dagli eventi: ognuna cerca i repository sul disco. */
const RELIST_MS = 2_000;
// I ticket si calcolano tutti insieme: i cambiamenti ravvicinati diventano una lettura sola.
const TICKETS_MS = 400;
const TICKETS_GAP_MS = 1_500;
// Dopo letture parziali dei ticket, ogni quanto al più se ne fa una completa; e ogni quanto se ne fa comunque una mentre
// qualcuno li guarda, perché un avviso può perdersi.
const WHOLE_TICKETS_MS = 60_000;
// Meno di 5 minuti di mezzo giro di POLL_MS: la lettura finisce poco dopo un controllo, e si aspetterebbe quello dopo ancora.
const SURE_TICKETS_MS = 5 * 60_000 - POLL_MS / 2;

/** Ciò che si sa di un workspace. Ogni risposta finisce qui sotto il proprio workspace: una in ritardo non può toccare quello attivo. */
interface Data {
  repos: readonly RepoInfo[] | null;            // null: elenco non ancora letto
  status: ReadonlyMap<RepoId, RepoStatus>;
  tickets: readonly Ticket[] | null;
  ticketsError: string | null;                  // perché l'ultima lettura dei ticket non è riuscita
  gone: ReadonlyMap<RepoId, RepoInfo>;          // aperti in una tab quando la loro cartella è sparita, e con lei il posto nell'elenco
  automatic: ReadonlyMap<RepoId, string | null>; // branch di integrazione letto quando non c'era una scelta manuale
}
interface Reading { repos: boolean; status: boolean }

const NO_DATA: Data = { repos: null, status: new Map(), tickets: null, ticketsError: null, gone: new Map(), automatic: new Map() };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Le parti della configurazione da cui dipendono elenco e stato dei repository. */
const reading = (ws: Workspace) => [ws.roots, ws.excluded, ws.extra, ws.integration];

/** Le parti della configurazione da cui dipendono i ticket. */
const grouping = (ws: Workspace) => [...reading(ws), ws.ticketPattern, ws.order, ws.done];
/** Le parti dello stato che, cambiando, cambiano i branch. */
const heads = (s: RepoStatus) => [s.head, s.branch, s.upstream, s.ahead, s.behind, s.otherAhead, s.lastFetch, s.integration, s.error];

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
  /** Il server manca da troppo per aspettare che torni da solo. */
  readonly unreachable = signal(false);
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
  readonly ticketsError = computed(() => this.current().ticketsError);
  /** Lettura dei ticket del workspace attivo in corso. */
  readonly readingTickets = signal(false);
  readonly totals = computed<ReadonlyMap<string, Totals>>(() => new Map([...this.data()].map(([id, d]) => [id, totalsOf(d.repos ?? [], d.status)])));

  // Le tab di repository spariti prima di aprire la finestra non si vedono, ma si tolgono dal salvataggio solo alla prossima modifica: un
  // disco scollegato può tornare. Chi sparisce a tab aperta invece resta, e lo dice.
  readonly tabs = computed<readonly RepoId[]>(() => {
    const present = new Set([...this.repos().map((r) => r.id), ...this.current().gone.keys()]);
    return this.view().tabs.filter((id) => present.has(id));
  });
  /** Il repository di una tab, se la sua cartella non esiste più. */
  missing(id: RepoId): RepoInfo | null {
    return this.current().gone.get(id) ?? (this.status().get(id)?.missing ? this.repos().find((r) => r.id === id) ?? null : null);
  }
  readonly activeTab = computed<Tab>(() => {
    const { active } = this.view();
    return !this.loaded() || this.tabs().includes(active) ? active : 'overview';
  });
  readonly query = computed(() => this.view().query);
  readonly filter = computed(() => this.view().filter);
  readonly sidebar = computed(() => this.ui().sidebar);
  readonly overview = computed(() => this.view().view);
  readonly find = computed(() => this.view().find);
  readonly open = computed(() => this.view().open);

  private present = false;
  private listening = false;
  private connection: AbortController | null = null;
  private missed = false;                         // eventi persi: alla riconnessione si rilegge tutto
  private outage = false;                         // l'avviso mostrato dipende dal server che non risponde
  private wake = () => {};
  private foregroundAt = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => { this.life.abort(); this.round?.abort(); this.leaveTickets(); clearTimeout(this.ticketTimer); clearTimeout(this.lostTimer); this.wake(); });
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
    this.leaveTickets();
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

  openRepo(id: RepoId): void { this.openRepos([id]); }

  /** Apre più repository in tab e porta al primo. */
  openRepos(ids: readonly RepoId[]): void {
    if (ids.length) this.patchView({ tabs: [...new Set([...this.tabs(), ...ids])], active: ids[0]! });
  }

  /** Come openRepos, ma ogni tab parte da un branch: se non è quello attivo, il grafo mostra solo lui. */
  openBranches(branches: readonly { repo: RepoId; ref: string }[]): void {
    for (const { repo, ref } of branches) {
      const active = this.status().get(repo)?.branch;
      const shown = this.graphRef(repo);
      const current = active !== undefined && ref === `refs/heads/${active}`;
      if (current && (shown === null || shown === ref)) continue;
      this.setGraphRef(repo, current ? null : ref);
      this.aims.add(`${this.selected()} ${repo}`);
    }
    this.openRepos(branches.map((b) => b.repo));
  }
  /** Vero una volta sola, se la tab va portata sul branch da cui la si è aperta. */
  takeAim(repo: RepoId): boolean { return this.aims.delete(`${this.selected()} ${repo}`); }
  private readonly aims = new Set<string>();

  closeTab(id: RepoId): void {
    const tabs = this.tabs();
    const at = tabs.indexOf(id);
    if (at < 0) return;
    const rest = tabs.filter((t) => t !== id);
    const active = this.activeTab();
    const ws = this.selected();
    if (ws !== null && this.current().gone.has(id)) this.patch(ws, (d) => ({ gone: new Map([...d.gone].filter(([other]) => other !== id)) }));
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
  setView(view: OverviewView): void { this.patchView({ view }); }
  setFind(find: string): void { this.patchView({ find }); }
  /** Apre o chiude una parte della panoramica; open uguale a come nasce non si conserva. */
  setOpen(part: string, open: boolean, initial: boolean): void {
    const { [part]: _, ...others } = this.view().open;
    this.patchView({ open: open === initial ? others : { ...others, [part]: open } });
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

  /** Segna concluso un branch a questo commit; null toglie il segno. Falso se non si è potuto salvare. */
  async setDone(repo: RepoInfo, ref: string, sha: string | null): Promise<boolean> {
    const ws = this.selected();
    try {
      await this.updateWorkspaces((fresh) => fresh.map((w) => {
        if (w.id !== ws) return w;
        const { [ref]: _, ...marks } = w.done[repo.path] ?? {};
        const { [repo.path]: __, ...others } = w.done;
        const next = sha === null ? marks : { ...marks, [ref]: sha };
        return { ...w, done: Object.keys(next).length ? { ...others, [repo.path]: next } : others };
      }));
      return true;
    } catch (error) {
      this.warn('Scelta non salvata.', error);
      return false;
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

  /** Elenco di un workspace qualsiasi, per chi lavora anche dopo che l'utente è passato a un altro. */
  reposOf(ws: string): readonly RepoInfo[] { return this.data().get(ws)?.repos ?? []; }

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
      // Che cosa dipende dalle scelte salvate lo sa il server.
      if (old && !same(grouping(old), grouping(ws))) this.touchTickets(ws.id, []);
    }
    const known = new Set(list.map((w) => w.id));
    // Di un workspace eliminato si perde anche lo stato dell'interfaccia, compreso quello ancora da salvare.
    for (const id of this.unsaved) if (!known.has(id)) this.unsaved.delete(id);
    this.ui.update((ui) => ([...ui.workspaces.keys()].every((id) => known.has(id)) ? ui : { ...ui, workspaces: new Map([...ui.workspaces].filter(([id]) => known.has(id))) }));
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
    if (ids) { this.suspect(ws, ids); return this.readSome(ws, ids); }
    for (const { id } of this.workspaces()) { this.mark(id, { repos: true, status: true }); this.touchTickets(id, null); }
    return this.restart();
  }

  /** Dopo un'operazione: rilegge un repository di un workspace qualsiasi. Si risolve quando il suo stato nuovo si vede. */
  reread(ws: string, repo: RepoId, what: 'files' | 'history'): Promise<void> {
    this.suspect(ws, [repo], what);
    return this.readSome(ws, [repo]);
  }

  // I ticket sono una lettura unica per tutto il workspace: si rifà solo se qualcosa è cambiato e se qualcuno li sta guardando.

  /** Tiene aggiornati i ticket del workspace attivo finché non si chiama la funzione restituita. */
  followTickets(): () => void {
    this.followers++;
    this.scheduleTickets();
    return () => { this.followers--; };
  }

  /** Legge tutti i ticket del workspace attivo; se una lettura è già in corso aspetta quella. */
  loadTickets(): Promise<void> {
    const ws = this.selected();
    if (ws !== null) this.staleTickets.set(ws, null);
    return this.readStaleTickets();
  }

  private readStaleTickets(): Promise<void> {
    const ws = this.selected();
    if (ws === null) return Promise.resolve();
    if (this.ticketRound?.ws === ws) return this.ticketRound.done;
    this.leaveTickets();
    // Senza una lettura completa riuscita non c'è nulla a cui aggiungere una parte.
    const stale = this.wholeTicketsAt.has(ws) ? this.staleTickets.get(ws) ?? null : null;
    this.staleTickets.delete(ws);
    this.readingTickets.set(true);
    const controller = new AbortController();
    const done = this.readTickets(ws, stale, controller.signal).finally(() => {
      // Interrotta: ciò che doveva leggere resta da leggere.
      if (controller.signal.aborted && !this.life.signal.aborted) this.touchTickets(ws, stale && [...stale]);
      if (this.ticketRound !== round) return;
      this.leaveTickets();
      this.ticketsAt = Date.now();
      this.scheduleTickets();
    });
    const round = this.ticketRound = { ws, controller, done };
    return done;
  }

  private async readTickets(ws: string, changed: ReadonlySet<RepoId> | null, signal: AbortSignal): Promise<void> {
    try {
      const tickets = await this.api.tickets(ws, signal, changed && [...changed]);
      if (signal.aborted) return;
      if (changed === null) this.wholeTicketsAt.set(ws, Date.now());
      if (changed === null) this.partialTickets.delete(ws); else this.partialTickets.add(ws);
      const old = this.data().get(ws)?.tickets;
      // Un ticket invariato resta lo stesso oggetto, come le righe di stato.
      const next = tickets.map((t) => old?.find((o) => o.code === t.code && same(o, t)) ?? t);
      const unchanged = old?.length === next.length && next.every((t, n) => t === old[n]);
      this.patch(ws, () => ({ tickets: unchanged ? old : next, ticketsError: null }));
    } catch (error) {
      if (signal.aborted) return;
      this.wholeTicketsAt.delete(ws);
      this.patch(ws, () => ({ ticketsError: message(error) }));
      this.report(error);
    }
  }

  private leaveTickets(): void {
    this.ticketRound?.controller.abort();
    this.ticketRound = null;
    this.readingTickets.set(false);
  }

  /** changed: i repository da rileggere, anche nessuno se è cambiato solo il modo di raggrupparli; null: tutti. */
  private touchTickets(ws: string, changed: readonly RepoId[] | null): void {
    const before = this.staleTickets.get(ws);
    this.staleTickets.set(ws, changed === null || before === null ? null : new Set([...(before ?? []), ...changed]));
    this.scheduleTickets();
  }

  private scheduleTickets(): void {
    const due = () => {
      const ws = this.selected();
      if (!this.followers || ws === null || this.ticketRound?.ws === ws || !this.loaded()) return false;
      const { tickets, ticketsError } = this.current();
      return (tickets === null && ticketsError === null) || this.staleTickets.has(ws);
    };
    if (this.ticketTimer !== undefined || !due()) return;
    const wait = this.current().tickets === null ? 0 : Math.max(TICKETS_MS, this.ticketsAt + TICKETS_GAP_MS - Date.now());
    this.ticketTimer = setTimeout(async () => {
      // Prima lo stato dei repository, che è rapido e si vede subito.
      for (let reading; reading !== this.main;) await (reading = this.main);
      this.ticketTimer = undefined;
      if (!this.life.signal.aborted && due()) void this.readStaleTickets();
    }, wait);
  }
  private followers = 0;
  private ticketRound: { ws: string; controller: AbortController; done: Promise<void> } | null = null;
  private ticketTimer: ReturnType<typeof setTimeout> | undefined;
  private ticketsAt = 0;
  private readonly staleTickets = new Map<string, ReadonlySet<RepoId> | null>();
  private readonly wholeTicketsAt = new Map<string, number>(); // ultima lettura completa dei ticket
  /** Workspace i cui ticket sono stati letti a pezzi dopo l'ultima lettura completa. */
  private readonly partialTickets = new Set<string>();

  /** Rilegge subito l'elenco dei repository di un workspace, senza lo stato. */
  reloadRepos(ws: string): Promise<void> { return this.readList(ws, this.life.signal); }

  /** Un worktree nuovo si vede solo rileggendo l'elenco. */
  private async relist(ws: string): Promise<void> {
    const running = this.relisting.get(ws);
    if (running) { running.again = true; return; }
    const state = { again: false };
    this.relisting.set(ws, state);
    const { signal } = this.life;
    try {
      do {
        const wait = (this.listedAt.get(ws) ?? 0) + RELIST_MS - Date.now();
        if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
        if (signal.aborted) return;
        state.again = false;
        await this.readList(ws, signal);
        // Se uno è già stato tolto l'elenco si rilegge subito: altrimenti resterebbe come errore.
        await this.readSome(ws, this.unsure(ws));
      } while (state.again);
    } catch (error) {
      if (!signal.aborted && ws === this.selected()) this.report(error);
    } finally { this.relisting.delete(ws); }
  }
  private readonly relisting = new Map<string, { again: boolean }>();

  /** Cresce quando i file di un repository del workspace attivo possono essere cambiati, anche se lo stato è uguale: chi ne mostra il contenuto lo rilegge. */
  readingsOf(repo: RepoId): number { return this.readings().get(`${this.selected()} ${repo}`)?.files ?? 0; }
  /** Cresce solo quando possono essere cambiati commit, branch o tag. */
  historyOf(repo: RepoId): number { return this.readings().get(`${this.selected()} ${repo}`)?.history ?? 0; }
  private readonly readings = signal<ReadonlyMap<string, { files: number; history: number }>>(new Map());
  /** Che cosa può essere cambiato in ogni repository dall'ultima lettura del suo stato: uno stato riletto per altri motivi, e uguale, non vuol dire nulla. */
  private readonly suspects = new Map<string, 'files' | 'history'>();

  private suspect(ws: string, ids: readonly RepoId[], what: 'files' | 'history' = 'history'): void {
    for (const id of ids) if (what === 'history' || !this.suspects.has(`${ws} ${id}`)) this.suspects.set(`${ws} ${id}`, what);
  }

  /** Da chiamare con ogni riga di stato, prima di conservarla. */
  private count(key: string, old: RepoStatus | undefined, line: RepoStatus): void {
    const why = this.suspects.get(key);
    this.suspects.delete(key);
    const history = why === 'history' || !old || !same(heads(old), heads(line));
    if (!why && !history && same(old, line)) return;
    this.grow(key, 1, Number(history));
  }
  private grow(key: string, files: number, history: number): void {
    this.readings.update((all) => { const before = all.get(key) ?? { files: 0, history: 0 }; return new Map(all).set(key, { files: before.files + files, history: before.history + history }); });
  }

  private readonly stale = new Map<string, Reading>();
  private readonly listedAt = new Map<string, number>(); // ultima lettura dell'elenco
  private readonly readAt = new Map<string, number>();   // ultima lettura completa dello stato
  private round: AbortController | null = null;
  private main: Promise<void> = Promise.resolve();
  private turn = 0;
  private listTurn = 0;
  private readonly appliedList = new Map<string, number>();
  private readonly appliedTurn = new Map<string, number>();

  private mark(ws: string, what: Reading): void {
    if (what.status) this.suspect(ws, (this.data().get(ws)?.repos ?? []).map((r) => r.id));
    const old = this.stale.get(ws);
    this.stale.set(ws, { repos: what.repos || (old?.repos ?? false), status: what.status || (old?.status ?? false) });
  }

  /** Annulla le letture in corso e riparte da ciò che è da rileggere. Si risolve quando il workspace attivo è aggiornato. */
  private restart(): Promise<void> {
    this.round?.abort();
    const { signal } = this.round = new AbortController();
    const first = this.selected();
    const main = this.main = this.readStale(first, signal).finally(() => this.scheduleTickets());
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
        if (failing) { await this.readList(ws, signal); await this.readSome(ws, this.unsure(ws)); }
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
    const turn = ++this.listTurn;
    const repos = await this.api.repos(ws, signal);
    signal.throwIfAborted();
    if (turn < (this.appliedList.get(ws) ?? 0)) return;
    this.appliedList.set(ws, turn);
    this.applyRepos(ws, repos);
    this.listedAt.set(ws, Date.now());
  }

  /**
   * full: solo questi repository; senza, tutti. shared: altri di cui sono cambiati solo i riferimenti.
   * Vero se un repository ha cominciato a dare errore: di solito la sua cartella non c'è più, e l'elenco va riletto.
   */
  private async readStatus(ws: string, full: readonly RepoId[] | undefined, signal: AbortSignal, shared: readonly RepoId[] = []): Promise<boolean> {
    const turn = ++this.turn;
    const before = this.config();
    let failing = false;
    for await (const line of this.api.status(ws, full, signal, shared)) {
      signal.throwIfAborted();
      const key = `${ws} ${line.id}`;
      // Una lettura lunga può consegnare una riga più vecchia di quella già letta da una richiesta partita dopo.
      if (turn < (this.appliedTurn.get(key) ?? 0)) continue;
      this.appliedTurn.set(key, turn);
      const old = this.data().get(ws)?.status.get(line.id);
      this.count(key, old, line);
      if (line.error !== undefined && old?.error === undefined) failing = true;
      if (line.error === undefined && before === this.config() && this.manualIntegration(ws, line.id) === undefined
        && this.data().get(ws)?.automatic.get(line.id) !== line.integration) {
        this.patch(ws, (d) => ({ automatic: new Map(d.automatic).set(line.id, line.integration) }));
      }
      // Una riga uguale resta lo stesso oggetto: chi la mostra non si ridisegna.
      if (same(old, line)) continue;
      this.patch(ws, (d) => ({ status: new Map(d.status).set(line.id, line) }));
      if (old && !same(heads(old), heads(line))) this.touchTickets(ws, [line.id]);
    }
    return failing;
  }

  /**
   * Chi è nell'elenco ma non ha uno stato, o dà errore: un worktree tolto e rifatto subito nella stessa cartella è di nuovo lì, e nessun
   * avviso lo dirà. Un errore che resta non fa girare a vuoto, perché conta solo quando comincia.
   */
  private unsure(ws: string): RepoId[] {
    const { repos, status } = this.data().get(ws) ?? NO_DATA;
    return (repos ?? []).filter((r) => (status.get(r.id) ?? { error: '' }).error !== undefined).map((r) => r.id);
  }

  /** In una richiesta sola: ciò che un repository e i suoi worktree hanno in comune il server lo legge una volta per richiesta. */
  private async readSome(ws: string, full: readonly RepoId[], shared: readonly RepoId[] = []): Promise<void> {
    if (!full.length && !shared.length) return;
    const { signal } = this.life;
    try {
      if (!await this.readStatus(ws, full, signal, shared)) return;
      await this.readList(ws, signal);
      await this.readSome(ws, this.unsure(ws));
    } catch (error) {
      if (signal.aborted) return;
      // Repository sparito: l'elenco è cambiato.
      if (error instanceof ApiError && error.status === 404) { this.mark(ws, { repos: true, status: false }); return this.restart(); }
      if (ws === this.selected()) this.report(error);
    }
  }

  /** Le cartelle in cui si è cercato l'ultimo elenco. */
  private readonly listedFrom = new Map<string, string>();

  private applyRepos(ws: string, list: readonly RepoInfo[]): void {
    const before = this.data().get(ws);
    // Se l'elenco è cambiato perché è cambiata la configurazione, chi non c'è più lo ha tolto l'utente.
    const config = this.workspaces().find((w) => w.id === ws);
    const where = JSON.stringify(config && [config.roots, config.excluded, config.extra]);
    const alone = this.listedFrom.get(ws) === where;
    this.listedFrom.set(ws, where);
    const next = list.map((repo) => before?.repos?.find((old) => old.id === repo.id && same(old, repo)) ?? repo);
    if (before?.repos?.length === next.length && next.every((repo, n) => repo === before.repos![n])) return;
    if (before?.repos) this.touchTickets(ws, []);
    const present = new Set(next.map((r) => r.id));
    const open = new Set(this.ui().workspaces.get(ws)?.tabs);
    const lost = alone ? (before?.repos ?? []).filter((r) => open.has(r.id) && !present.has(r.id)) : [];
    this.patch(ws, (d) => ({
      repos: next,
      gone: new Map([...d.gone, ...lost.map((r) => [r.id, r] as const)].filter(([id]) => open.has(id) && !present.has(id))),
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
      this.lost();
      await pause(delay);
      delay = Math.min(delay * 2, MAX_RETRY_MS);
    }
  }

  /** La connessione è tornata: gli eventi persi nel frattempo no, quindi si rilegge tutto. */
  private lost(): void {
    if (this.offline()) return;
    this.offline.set(true);
    this.lostTimer = setTimeout(() => this.unreachable.set(true), UNREACHABLE_MS);
  }
  private lostTimer: ReturnType<typeof setTimeout> | undefined;

  private catchUp(): void {
    this.missed = false;
    this.offline.set(false);
    this.unreachable.set(false);
    clearTimeout(this.lostTimer);
    if (this.outage) { this.outage = false; this.notice.set(null); }
    for (const { id } of this.workspaces()) { this.mark(id, { repos: true, status: true }); this.touchTickets(id, null); }
    this.reload();
    if (this.unsaved.size || this.generalUnsaved || this.colorsUnsaved) this.scheduleSave();
  }

  private receive(event: ServerEvent): void {
    if (event.type === 'alive') this.build.set(event.build ?? null);
    if (event.type === 'workspaces') this.reload();
    if (event.type !== 'changed') return;
    // Un avviso che non dice che cosa è cambiato vale per tutto.
    this.changed.set(event.repo, both(this.changed.get(event.repo), event.what ?? 'worktrees'));
    this.changedTimer ??= setTimeout(() => {
      this.changedTimer = undefined;
      const changed = new Map(this.changed);
      this.changed.clear();
      for (const [ws, { repos }] of this.data()) {
        const here = [...changed.keys()].filter((id) => repos?.some((r) => r.id === id));
        const where = (test: (what: ChangeKind) => boolean) => here.filter((id) => test(changed.get(id)!));
        const [files, branches] = [where(touchesFiles), where(touchesBranches)];
        for (const id of [...files, ...branches]) this.suspect(ws, [id], touchesHistory(changed.get(id)!) ? 'history' : 'files');
        // Dei soli tag lo stato non dice nulla: lo sa solo chi mostra il grafo.
        for (const id of where((what) => touchesHistory(what) && !touchesBranches(what))) this.grow(`${ws} ${id}`, 0, 1);
        void this.readSome(ws, files, branches.filter((id) => !files.includes(id)));
        if (branches.length) this.touchTickets(ws, branches);
        if (here.some((id) => changed.get(id) === 'worktrees')) void this.relist(ws);
      }
    }, CHANGED_MS);
  }
  private readonly changed = new Map<RepoId, ChangeKind>();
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
    // Le letture parziali si fidano degli avvisi: ogni tanto se ne controlla il risultato. Dopo una lettura non riuscita si conta
    // da quella, e si aspetta di più: altrimenti si ripeterebbe a ogni giro.
    const whole = this.wholeTicketsAt.get(ws);
    const wait = whole !== undefined && this.partialTickets.has(ws) ? WHOLE_TICKETS_MS : SURE_TICKETS_MS;
    if (Date.now() - (whole ?? this.ticketsAt) >= wait) this.touchTickets(ws, null);
    const tab = this.activeTab();
    const list = this.old(this.listedAt, ws);
    // Un file modificato senza git add non dà avvisi: qualunque tab sia aperta, ogni minuto si rileggono tutti.
    const all = tab === 'overview' || this.old(this.readAt, ws);
    // Anche i commit: un avviso può perdersi.
    if (!all) { this.suspect(ws, [tab]); void this.readSome(ws, [tab]); }
    if (!all && !list) return;
    this.mark(ws, { repos: list, status: all });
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
      if (Date.now() - (this.wholeTicketsAt.get(id) ?? 0) >= WHOLE_TICKETS_MS) this.touchTickets(id, null);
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
