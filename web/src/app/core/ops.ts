import { DestroyRef, effect, inject, Service, signal, untracked } from '@angular/core';
import type { JobInfo, Operation, Outcome, RepoId } from '../../../../shared/api';
import { Api, ApiError } from './api';
import { Drafts } from './drafts';
import { Runs } from './runs';
import { Store } from './store';
import { TerminalText } from './terminal';

const LOOK_MS = 2_000;
/** Da quando un'operazione si mostra come "in corso": prima basta il pulsante che gira. */
const SLOW_MS = 500;
/** Quanto si aspetta al massimo lo stato nuovo, prima di permettere un'altra operazione. */
const REREAD_MS = 10_000;
const STARTED_KEY = 'gitworkspaces-ops';

/** Dove nella tab si è chiesta l'operazione: lì se ne mostra l'esito. */
export type Place = 'top' | 'files' | 'commit' | 'diff';

const INDEX_ONLY: readonly string[] = ['stage', 'unstage', 'hunk'] satisfies Operation['op'][];
const PLACES: Partial<Record<string, Place>> = { commit: 'commit', stage: 'files', unstage: 'files', hunk: 'diff' };

/** Un'operazione su un repository, in corso o finita. Vive fuori dalla tab, che si può chiudere o cambiare mentre lei continua. */
export class OpRun {
  /** Serve per interromperla: arriva con la prima riga della risposta. */
  readonly job = signal<string | null>(null);
  readonly output = signal('');
  /** null a operazione finita: l'esito non si sa. */
  readonly outcome = signal<Outcome | null>(null);
  /** Vera finché non è finita e lo stato nuovo del repository non è stato letto. */
  readonly busy = signal(true);
  readonly ended = signal(false);
  readonly slow = signal(false);
  readonly cancelling = signal(false);
  /** Perché non si è riusciti a interromperla. */
  readonly problem = signal<string | null>(null);
  /** La risposta si è interrotta, o era di una pagina ricaricata: l'esito si chiede al server. */
  readonly lost = signal(false);
  lostAt = 0;
  /** L'output si vede; null: come conviene di solito. */
  readonly open = signal<boolean | null>(null);
  readonly kind: string;

  /** operation: assente se l'ha avviata un'altra finestra. */
  constructor(readonly ws: string, readonly repo: RepoId, readonly operation: Operation | null, readonly place: Place, readonly started = Date.now(), kind = operation?.op as string) { this.kind = kind; }
}

/** Ciò che basta a riconoscere dopo un ricaricamento un'operazione avviata da questa scheda. */
interface Started { job: string; ws: string; repo: RepoId; place: Place; operation: Operation; at: number }

/** Le operazioni sui singoli repository: una alla volta per ognuno. */
@Service()
export class Ops {
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  private readonly drafts = inject(Drafts);
  private readonly runs = inject(Runs);
  /** In corso, o finite e non ancora viste. */
  readonly list = signal<readonly OpRun[]>([]);
  /** L'ultimo successo, da leggere ad alta voce: per chi guarda è già scritto dove l'operazione è partita. */
  readonly spoken = signal('');
  private readonly loadedAt = Date.now();
  private gone = false;
  private looking = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => { this.gone = true; clearTimeout(this.timer); });
    effect(() => { const seen = this.runs.seen(); if (seen) untracked(() => this.accept(seen.jobs, seen.asked)); });
  }

  /** Quella che impedisce di cominciarne un'altra nello stesso repository. */
  current(ws: string | undefined, repo: RepoId): OpRun | null { return this.list().find((run) => run.ws === ws && run.repo === repo && run.busy()) ?? null; }
  /** L'ultima chiesta in quel punto della tab. */
  at(ws: string | undefined, repo: RepoId, place: Place): OpRun | null { return this.list().findLast((run) => run.ws === ws && run.repo === repo && run.place === place) ?? null; }

  /** Avvia un'operazione; null se nel repository ce n'è già una in corso. */
  start(ws: string, repo: RepoId, operation: Operation, place: Place): OpRun | null {
    if (this.current(ws, repo)) return null;
    const run = new OpRun(ws, repo, operation, place);
    this.spoken.set('');
    this.enlist(run);
    void this.follow(run, operation);
    return run;
  }

  private enlist(run: OpRun): void {
    for (const old of this.list()) if (old.ws === run.ws && old.repo === run.repo && old.place === run.place) this.dismiss(old);
    this.list.update((all) => [...all, run]);
    setTimeout(() => { if (run.busy()) run.slow.set(true); }, SLOW_MS);
  }

  /** Il suo esito è stato visto, o non interessa più. */
  dismiss(run: OpRun): void {
    if (run.busy()) return;
    this.list.update((all) => all.filter((other) => other !== run));
    const job = run.job();
    if (job === null) return;
    writeStarted(readStarted().filter((s) => s.job !== job));
    this.runs.forgetJob(job);
  }

  private async follow(run: OpRun, operation: Operation): Promise<void> {
    const text = new TerminalText();
    try {
      for await (const line of this.api.run(run.ws, run.repo, operation)) {
        if (line.type === 'start') {
          run.job.set(line.job);
          if (!INDEX_ONLY.includes(run.kind)) writeStarted([...readStarted(), { job: line.job, ws: run.ws, repo: run.repo, place: run.place, operation, at: run.started }]);
          if (run.cancelling()) void this.stop(run, line.job);
        } else if (line.type === 'output') { text.add(line.text); run.output.set(text.read()); } else {
          const { type: _, ...outcome } = line;
          await this.finish(run, outcome);
        }
      }
    } catch (error) {
      if (run.ended()) return;
      const known = error instanceof ApiError ? error : new ApiError(error instanceof Error ? error.message : String(error), 0);
      // Il server ha risposto con un rifiuto: non è partito nulla.
      if (run.job() === null && known.status !== 0) { await this.finish(run, { ok: false, ...(known.code ? { code: known.code } : {}), message: known.message }); return; }
    }
    if (run.ended()) return;
    // Senza l'identificativo non la si può ritrovare.
    if (run.job() === null) { await this.finish(run, null); return; }
    run.lost.set(true);
    run.lostAt = Date.now();
    void this.look();
  }

  private async finish(run: OpRun, outcome: Outcome | null): Promise<void> {
    if (run.ended()) return;
    run.ended.set(true);
    run.outcome.set(outcome);
    const { operation } = run;
    if (outcome?.ok && operation?.op === 'commit') this.drafts.committed(run.repo, operation.message, operation.amend);
    const reading = this.store.reread(run.ws, run.repo, INDEX_ONLY.includes(run.kind) ? 'files' : 'history');
    await Promise.race([reading, new Promise((ok) => setTimeout(ok, REREAD_MS))]).catch(() => {});
    run.busy.set(false);
    if (outcome?.ok) this.spoken.set(outcome.message);
    if (outcome?.ok && !outcome.check && INDEX_ONLY.includes(run.kind)) this.dismiss(run);
  }

  cancel(run: OpRun): void {
    if (run.ended()) return;
    run.cancelling.set(true);
    run.problem.set(null);
    const job = run.job();
    if (job !== null) void this.stop(run, job);
  }

  private async stop(run: OpRun, job: string): Promise<void> {
    try {
      if ((await this.api.cancel(job)).cancelled || run.ended()) return;
      run.problem.set('Per il server non c’è più nulla da interrompere: l’operazione è appena finita, o non la conosce più.');
    } catch (error) { run.problem.set(`Non è stato possibile interrompere: ${error instanceof Error ? error.message : String(error)}.`); }
    run.cancelling.set(false);
  }

  // --- Operazioni di cui si è persa la risposta

  /** Chiede al server com'è andata, finché qualcosa resta in corso: nessun evento ne dice la fine. */
  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    clearTimeout(this.timer);
    const asked = Date.now();
    try {
      const workspaces = this.store.workspaces().map((w) => w.id);
      const jobs = (await Promise.all(workspaces.map(async (ws) => (await this.api.jobs(ws)).map((info) => ({ ws, info }))))).flat();
      if (!this.gone) this.accept(jobs, asked);
    } catch { /* se il server non risponde lo dice già l'avviso di connessione */ } finally { this.looking = false; }
    this.later();
  }
  private later(): void {
    clearTimeout(this.timer);
    if (!this.gone && this.list().some((run) => run.lost() && !run.ended())) this.timer = setTimeout(() => void this.look(), LOOK_MS);
  }

  private accept(jobs: readonly { ws: string; info: JobInfo }[], asked: number): void {
    this.recover(jobs.filter(({ info }) => info.targets === undefined), new Set(this.store.workspaces().map((w) => w.id)));
    for (const run of this.list()) {
      if (!run.lost() || run.ended()) continue;
      const info = jobs.find((job) => job.info.id === run.job())?.info;
      // Un elenco chiesto prima di perderne la risposta può essere più vecchio di lei: che non ci sia non vuol dire nulla.
      if (info || asked >= run.lostAt) this.update(run, info);
    }
    this.later();
  }

  /** Quelle che questa pagina non ha: in corso quando si è aperta, o avviate da questa scheda prima di ricaricarla. */
  private recover(jobs: readonly { ws: string; info: JobInfo }[], workspaces: ReadonlySet<string>): void {
    const have = new Set(this.list().map((run) => run.job()));
    const started = readStarted();
    const runs = [
      ...started.filter((s) => workspaces.has(s.ws)).map((s) => [s.job, new OpRun(s.ws, s.repo, s.operation, s.place, s.at)] as const),
      ...jobs.filter(({ info }) => info.ended === undefined && info.started < this.loadedAt && !started.some((s) => s.job === info.id))
        .map(({ ws, info }) => [info.id, new OpRun(ws, info.repos[0]!, null, PLACES[info.kind] ?? 'top', info.started, info.kind)] as const),
    ];
    for (const [job, run] of runs) {
      if (have.has(job)) continue;
      run.job.set(job);
      run.lost.set(true);
      this.enlist(run);
    }
  }

  private update(run: OpRun, info: JobInfo | undefined): void {
    if (info?.output) { const text = new TerminalText(); text.add(info.output); run.output.set(text.read()); }
    if (!info || info.ended !== undefined) void this.finish(run, info?.outcome ?? null);
  }
}

// Nella memoria della scheda, che sopravvive a un ricaricamento e non si divide con le altre finestre.
function readStarted(): Started[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(STARTED_KEY) ?? '[]');
    return Array.isArray(saved) ? saved as Started[] : [];
  } catch { return []; }
}
function writeStarted(list: Started[]): void {
  try { sessionStorage.setItem(STARTED_KEY, JSON.stringify(list)); } catch { /* piena o vietata: si perde solo il ricordo */ }
}
