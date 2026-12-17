import { computed, DestroyRef, effect, inject, Service, signal, untracked } from '@angular/core';
import type { GroupAction, GroupResult, GroupRow, GroupTarget, JobInfo } from '../../../../shared/api';
import { Api, ApiError } from './api';
import { Store } from './store';

const LOOK_MS = 2_000;

/** Riconosce una riga tra anteprima ed esito: il server rimanda il bersaglio com'era. */
export const targetKey = ({ repo, ref }: GroupTarget): string => `${repo}:${ref ?? ''}`;

/** Un'azione di gruppo in corso o finita. Vive fuori dalla finestra di dialogo, che si può chiudere e riaprire. */
export class GroupRun {
  readonly results = signal<ReadonlyMap<string, GroupResult>>(new Map());
  /** Serve per annullare: arriva con la prima riga della risposta. */
  readonly job = signal<string | null>(null);
  readonly ended = signal(false);
  readonly cancelling = signal(false);
  /** Il server non ha accettato la richiesta: non è partito nulla. */
  readonly refused = signal<ApiError | null>(null);
  /** La connessione si è interrotta: l'operazione continua, ma gli esiti che mancano non arrivano più. */
  readonly lost = signal(false);
  /** Una finestra di dialogo la sta mostrando. */
  readonly shown = signal(false);
  /** Si risolve quando non c'è più nulla da aspettare. */
  finished: Promise<void> = Promise.resolve();

  readonly outcomes = computed(() => {
    const all = [...this.results().values()];
    const ok = all.filter((r) => r.ok).length;
    const cancelled = all.filter((r) => r.code === 'cancelled').length;
    return { ok, cancelled, failed: all.length - ok - cancelled, silent: this.ended() ? this.rows.length - all.length : 0 };
  });
  readonly unsuccessful = computed(() => (this.ended() ? this.rows.filter((row) => !this.results().get(targetKey(row.target))?.ok) : []));

  constructor(readonly ws: string, readonly action: GroupAction, readonly rows: readonly GroupRow[], readonly skipped: readonly GroupRow[], readonly scope: string) {}
}

/** Lavoro che il server sta eseguendo e di cui questa pagina non ha gli esiti: è partito prima di ricaricarla, o da un'altra finestra. */
export interface FoundJob { ws: string; info: JobInfo }

/** Le azioni di gruppo: chi le avvia può chiudere la finestra di dialogo, loro continuano. */
@Service()
export class Runs {
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  readonly mine = signal<readonly GroupRun[]>([]);
  private readonly found = signal<readonly FoundJob[]>([]);
  readonly others = computed(() => {
    const own = new Set(this.mine().filter((run) => !run.lost()).map((run) => run.job()));
    return this.found().filter((job) => !own.has(job.info.id));
  });

  constructor() {
    // Alla partenza, al ritorno del server e quando una connessione si perde; poi finché ce ne sono, perché nessun evento ne dice la fine.
    effect(() => {
      const workspaces = this.store.workspaces().map((w) => w.id);
      const lost = this.mine().some((run) => run.lost());
      if (!this.store.offline() && (workspaces.length || lost)) untracked(() => void this.look());
    });
    inject(DestroyRef).onDestroy(() => { clearTimeout(this.timer); this.gone = true; });
  }
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gone = false;

  private async look(): Promise<void> {
    clearTimeout(this.timer);
    const ids = this.store.workspaces().map((w) => w.id);
    try {
      const lists = await Promise.all(ids.map(async (ws) => (await this.api.jobs(ws)).map((info) => ({ ws, info }))));
      this.found.set(lists.flat());
    } catch { /* se il server non risponde lo dice già l'avviso di connessione, e al suo ritorno si ricomincia */ return; }
    if (this.gone) return;
    clearTimeout(this.timer);
    if (this.others().length) this.timer = setTimeout(() => void this.look(), LOOK_MS);
  }

  /** Esegue le righe date, e solo quelle: i bersagli tornano al server come li ha mandati. */
  start(ws: string, action: GroupAction, rows: readonly GroupRow[], scope: string, skipped: readonly GroupRow[] = []): GroupRun {
    const run = new GroupRun(ws, action, rows, skipped, scope);
    this.mine.update((all) => [...all, run]);
    run.finished = this.follow(run);
    return run;
  }

  private async follow(run: GroupRun): Promise<void> {
    try {
      for await (const line of this.api.groupRun(run.ws, run.action, run.rows.map((row) => row.target))) {
        if ('type' in line) {
          run.job.set(line.job);
          if (run.cancelling()) void this.stop(line.job);
        } else run.results.update((all) => new Map(all).set(targetKey(line.target), line));
      }
    } catch (error) {
      const known = error instanceof ApiError ? error : new ApiError(error instanceof Error ? error.message : String(error), 0);
      if (run.job() === null && known.status !== 0) run.refused.set(known);
      else run.lost.set(true);
    } finally { run.ended.set(true); }
  }

  cancel(run: GroupRun): void {
    run.cancelling.set(true);
    const job = run.job();
    if (job !== null) void this.stop(job);
  }

  async cancelJob(id: string): Promise<void> {
    await this.stop(id);
    await this.look();
  }

  private async stop(job: string): Promise<void> {
    try { await this.api.cancel(job); } catch (error) { this.store.notice.set(`Non è stato possibile annullare. ${error instanceof Error ? error.message : ''}`.trim()); }
  }

  forget(run: GroupRun): void { this.mine.update((all) => all.filter((other) => other !== run)); }
}
