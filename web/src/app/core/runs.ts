import { computed, DestroyRef, effect, inject, Service, signal, untracked } from '@angular/core';
import type { GroupAction, GroupResult, GroupRow, GroupTarget, JobInfo } from '../../../../shared/api';
import { Api, ApiError } from './api';
import { Store } from './store';

const LOOK_MS = 2_000;
const STARTED_KEY = 'gitworkspaces-runs';

/** Riconosce una riga tra anteprima ed esito: il server rimanda il bersaglio com'era. */
export const targetKey = ({ repo, ref }: GroupTarget): string => `${repo}:${ref ?? ''}`;

/** Un'azione di gruppo in corso o finita. Vive fuori dalla finestra di dialogo, che si può chiudere e riaprire. */
export class GroupRun {
  readonly results = signal<ReadonlyMap<string, GroupResult>>(new Map());
  /** Serve per annullare: arriva con la prima riga della risposta. */
  readonly job = signal<string | null>(null);
  readonly ended = signal(false);
  readonly cancelling = signal(false);
  /** Perché l'annullamento non è riuscito. */
  readonly problem = signal<string | null>(null);
  /** Il server non ha accettato la richiesta: non è partito nulla. */
  readonly refused = signal<ApiError | null>(null);
  /** La risposta si è interrotta, o è di una pagina ricaricata: gli esiti si chiedono al server ogni tanto. */
  readonly lost = signal(false);
  /** Una finestra di dialogo la sta mostrando. */
  readonly shown = signal(false);

  /** silent: righe di cui non si saprà più l'esito. Non sono fallimenti. */
  readonly outcomes = computed(() => {
    const all = [...this.results().values()];
    const ok = all.filter((r) => r.ok).length;
    const cancelled = all.filter((r) => r.code === 'cancelled').length;
    return { ok, cancelled, failed: all.length - ok - cancelled, silent: this.ended() && !this.refused() ? this.rows.length - all.length : 0 };
  });
  /** Finita senza che se ne sappia nulla. */
  readonly unknown = computed(() => this.rows.length > 0 && this.outcomes().silent === this.rows.length);
  readonly unsuccessful = computed(() => (this.ended() ? this.rows.filter((row) => !this.results().get(targetKey(row.target))?.ok) : []));

  constructor(readonly ws: string, readonly action: GroupAction, readonly rows: readonly GroupRow[], readonly skipped: readonly GroupRow[], readonly scope: string) {}

  add(results: readonly GroupResult[]): void {
    this.results.update((all) => new Map([...all, ...results.map((r) => [targetKey(r.target), r] as const)]));
  }
}

/** Operazione su un solo repository che questa pagina non ha avviato. Finita, il suo esito è in info.outcome, se il server lo ricorda. */
export interface FoundJob { ws: string; info: JobInfo; ended: boolean }

/** Ciò che basta a riconoscere dopo un ricaricamento un'azione avviata da questa scheda, e a rifarne l'anteprima. */
interface Started { job: string; ws: string; action: GroupAction; scope: string; rows: GroupRow[] }

/** Riga di un'azione di cui si hanno solo i bersagli. */
const rowOf = (target: GroupTarget): GroupRow => ({ target, commits: 0, selected: true, skip: null, warning: target.warning ?? null, destination: target.destination ?? null });

/** Le azioni di gruppo: chi le avvia può chiudere la finestra di dialogo, loro continuano. */
@Service()
export class Runs {
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  readonly mine = signal<readonly GroupRun[]>([]);
  readonly others = signal<readonly FoundJob[]>([]);
  /** L'ultimo elenco dei lavori letto dal server, di ogni tipo: chi segue le operazioni sui singoli repository parte da qui. */
  readonly seen = signal<{ asked: number; jobs: readonly { ws: string; info: JobInfo }[] } | null>(null);
  /** Solo della pagina com'era prima: ciò che parte dopo lo segue chi lo ha avviato. */
  private readonly loadedAt = Date.now();
  private readonly following = () => this.others().some((job) => !job.ended) || this.mine().some((run) => run.lost() && !run.ended());

  constructor() {
    // Alla partenza, al ritorno del server e quando una risposta si interrompe; poi finché c'è qualcosa da seguire, perché nessun evento ne dice la fine.
    const workspaces = computed(() => this.store.workspaces().length);
    const lost = computed(() => this.mine().some((run) => run.lost() && !run.ended()));
    effect(() => {
      // Si leggono tutti prima di decidere: un segnale che non si legge non fa ripartire l'effetto.
      const [offline, some, interrupted] = [this.store.offline(), workspaces() > 0, lost()];
      if (!offline && (some || interrupted)) untracked(() => void this.look());
    });
    inject(DestroyRef).onDestroy(() => { clearTimeout(this.timer); this.gone = true; });
  }
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gone = false;
  private turn = 0;

  private async look(): Promise<void> {
    clearTimeout(this.timer);
    const turn = ++this.turn;
    const asked = Date.now();
    const workspaces = this.store.workspaces().map((w) => w.id);
    let jobs: { ws: string; info: JobInfo }[];
    try {
      jobs = (await Promise.all(workspaces.map(async (ws) => (await this.api.jobs(ws)).map((info) => ({ ws, info }))))).flat();
    } catch { /* se il server non risponde lo dice già l'avviso di connessione, e al suo ritorno si ricomincia */ return; }
    if (this.gone || turn !== this.turn) return;
    this.seen.set({ asked, jobs });
    this.recover(jobs);
    const known = new Map(jobs.map((j) => [j.info.id, j.info]));
    for (const run of this.mine()) {
      if (!run.lost() || run.ended()) continue;
      const info = known.get(run.job() ?? '');
      run.add(info?.results ?? []);
      if (!info || info.ended !== undefined) run.ended.set(true);
    }
    this.followSingle(jobs.filter((j) => j.info.targets === undefined));
    if (this.following()) this.timer = setTimeout(() => void this.look(), LOOK_MS);
  }

  /** Azioni di gruppo che questa pagina non ha: già in corso quando si è aperta, oppure avviate da questa scheda e mai guardate. */
  private recover(jobs: readonly { ws: string; info: JobInfo }[]): void {
    const started = readStarted();
    const have = new Set(this.mine().map((run) => run.job()));
    const found = jobs.flatMap(({ ws, info }) => {
      const own = started.find((s) => s.job === info.id);
      return info.targets && (own || (info.ended === undefined && info.started < this.loadedAt))
        ? [{ job: info.id, ws, action: info.kind.slice('group-'.length) as GroupAction, scope: own?.scope ?? '', rows: own?.rows ?? info.targets.map(rowOf) }] : [];
    });
    // Di quelle che il server non ricorda più l'esito non si saprà: si dice, invece di tacere.
    const forgotten = started.filter((s) => !jobs.some((j) => j.info.id === s.job) && this.store.workspaces().some((w) => w.id === s.ws));
    const runs = [...found, ...forgotten].filter((s) => !have.has(s.job)).map((s) => {
      const run = new GroupRun(s.ws, s.action, s.rows, [], s.scope);
      run.job.set(s.job);
      run.lost.set(true);
      return run;
    });
    if (runs.length) this.mine.update((all) => [...all, ...runs]);
  }

  private followSingle(jobs: readonly { ws: string; info: JobInfo }[]): void {
    const running = jobs.filter((j) => j.info.started < this.loadedAt && j.info.ended === undefined);
    const over = this.others().filter((old) => !running.some((j) => j.info.id === old.info.id))
      .map((old) => ({ ...old, info: jobs.find((j) => j.info.id === old.info.id)?.info ?? old.info, ended: true }));
    this.others.set([...running.map((j) => ({ ...j, ended: false })), ...over]);
  }

  /** Esegue le righe date, e solo quelle: i bersagli tornano al server come li ha mandati. */
  start(ws: string, action: GroupAction, rows: readonly GroupRow[], scope: string, skipped: readonly GroupRow[] = []): GroupRun {
    const run = new GroupRun(ws, action, rows, skipped, scope);
    this.mine.update((all) => [...all, run]);
    void this.follow(run);
    return run;
  }

  private async follow(run: GroupRun): Promise<void> {
    try {
      for await (const line of this.api.groupRun(run.ws, run.action, run.rows.map((row) => row.target))) {
        if ('type' in line) {
          run.job.set(line.job);
          writeStarted([...readStarted(), { job: line.job, ws: run.ws, action: run.action, scope: run.scope, rows: [...run.rows] }]);
          if (run.cancelling()) void this.stop(run, line.job);
        } else run.add([line]);
      }
      run.ended.set(true);
    } catch (error) {
      const known = error instanceof ApiError ? error : new ApiError(error instanceof Error ? error.message : String(error), 0);
      if (run.job() === null && known.status !== 0) run.refused.set(known);
      run.lost.set(true);
      // Senza l'identificativo non la si può ritrovare: se è partita, comparirà tra quelle in corso.
      if (run.job() === null) run.ended.set(true);
    }
  }

  cancel(run: GroupRun): void {
    run.cancelling.set(true);
    run.problem.set(null);
    const job = run.job();
    if (job !== null) void this.stop(run, job);
  }

  private async stop(run: GroupRun, job: string): Promise<void> {
    let problem = '';
    try {
      if ((await this.api.cancel(job)).cancelled) return;
      problem = 'Per il server non c’è più nulla da annullare: l’operazione è finita, o non la conosce più.';
    } catch (error) { problem = `Non è stato possibile annullare: ${error instanceof Error ? error.message : String(error)}.`; }
    run.cancelling.set(false);
    if (run.ended()) return;
    run.problem.set(problem);
    if (!run.shown()) this.store.notice.set(problem);
  }

  /** Perché non si è potuto annullare; null se è riuscito. */
  async cancelJob(id: string): Promise<string | null> {
    try {
      if ((await this.api.cancel(id)).cancelled) return null;
      return 'Non c’è più nulla da annullare: l’operazione è già finita.';
    } catch (error) { return `Non è stato possibile annullare: ${error instanceof Error ? error.message : String(error)}.`; } finally { void this.look(); }
  }

  /** Il suo esito è stato visto, o non interessa. */
  forget(run: GroupRun): void {
    this.mine.update((all) => all.filter((other) => other !== run));
    writeStarted(readStarted().filter((s) => s.job !== run.job()));
  }
  forgetJob(id: string): void { this.others.update((all) => all.filter((job) => job.info.id !== id)); }
}

// Nella memoria della scheda, che sopravvive a un ricaricamento e non si divide con le altre finestre. Se non è disponibile si perde solo il ricordo.
function readStarted(): Started[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STARTED_KEY) ?? '[]');
    return Array.isArray(saved) ? saved as Started[] : [];
  } catch { return []; }
}
function writeStarted(list: Started[]): void {
  try { sessionStorage.setItem(STARTED_KEY, JSON.stringify(list)); } catch { /* piena o vietata */ }
}
