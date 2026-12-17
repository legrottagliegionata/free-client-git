import { computed, signal } from '@angular/core';
import type { Commit, LogPage } from '../../../../shared/api';
import { ApiError, type LogQuery } from '../core/api';
import { createLanes, type LaneRow } from './lanes';

export const PAGE = 300;
/** Cambiando branch, quanto restano i commit di quello prima se la risposta non arriva: di solito arriva prima, e nulla lampeggia. */
const PATIENCE_MS = 150;
/** Il massimo che il server dà in una volta. */
const MOST = 50_000;

export interface LogRow { commit: Commit; lane: LaneRow }

/**
 * I commit del grafo, letti a pagine dal più recente. Se branch o tag cambiano la numerazione delle pagine non vale più:
 * si rilegge in una volta sola quanto era già stato letto, e ciò che si vede cambia solo quando la risposta è arrivata.
 */
export class CommitLog {
  readonly rows = signal<readonly LogRow[]>([]);
  /** Branch scelto; null per tutti. */
  readonly scope = signal<string | null>(null);
  /** Branch locali e remoti tra cui scegliere. */
  readonly refs = signal<readonly string[]>([]);
  readonly more = signal(false);
  readonly shallow = signal(false);
  /** Falso finché non è arrivata la prima pagina del branch scelto. */
  readonly loaded = signal(false);
  /** Corsie aperte insieme, al massimo, in ciò che si è letto. */
  readonly lanes = signal(1);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  /** Impronta di branch, tag e HEAD dell'ultima lettura. */
  readonly version = signal<string | null>(null);
  /** Il branch scelto che non esiste più. */
  readonly gone = signal<string | null>(null);
  private readonly places = computed(() => new Map(this.rows().map((row, n) => [row.commit.sha, n])));

  /** Chi mostra il grafo può tenere ferma la vista: riceve le righe nuove un momento prima che ci siano. vanished: il commit scelto non c'è più. */
  replacing: ((next: readonly LogRow[], vanished: boolean) => void) | null = null;
  /** I commit che si vedono adesso: dopo una rilettura deve essercene ancora almeno uno, anche se sopra ne sono arrivati molti. */
  inView: (() => readonly string[]) | null = null;

  /** Il commit scelto: se è nel grafo, una rilettura non lo perde. */
  chosen: (() => string | null) | null = null;

  private round: { controller: AbortController; kind: 'all' | 'next' } | null = null;
  private again = false;
  private trunk: string | null = null;
  private fading: ReturnType<typeof setTimeout> | undefined;
  private place = createLanes();

  constructor(private readonly ask: (query: LogQuery, signal: AbortSignal) => Promise<LogPage>) {}

  indexOf(sha: string | null): number { return sha === null ? -1 : this.places().get(sha) ?? -1; }

  /** Cambia branch e riparte dalla prima pagina. */
  open(ref: string | null): void {
    this.round?.controller.abort();
    this.round = null;
    this.again = false;
    this.scope.set(ref);
    this.loaded.set(false);
    this.version.set(null);
    this.more.set(false);
    clearTimeout(this.fading);
    this.fading = setTimeout(() => this.forget(), PATIENCE_MS);
    void this.refresh();
  }

  /** Toglie i commit del branch di prima: sotto il nome di quello nuovo direbbero il falso. */
  private forget(): void {
    clearTimeout(this.fading);
    if (!this.loaded()) { this.rows.set([]); this.lanes.set(1); }
  }

  /** Rilegge ciò che è già nel grafo. Durante una rilettura se ne accoda una sola. */
  async refresh(): Promise<void> {
    if (this.round?.kind === 'all') { this.again = true; return; }
    do {
      this.again = false;
      await this.run('all', async (signal) => {
        const ref = this.scope();
        if (!this.loaded()) {
          const page = await this.ask({ ref, limit: PAGE }, signal);
          return () => this.replace(page, PAGE);
        }
        const wanted = new Set(this.inView?.());
        const chosen = this.chosen?.() ?? null;
        const kept = this.indexOf(chosen) < 0 ? null : chosen;
        for (let limit = this.rows().length + PAGE; ; limit *= 4) {
          const page = await this.ask({ ref, limit: Math.min(limit, MOST), known: this.version() ?? undefined }, signal);
          if (page.unchanged) return () => {};
          const at = page.commits.findLastIndex((c) => wanted.has(c.sha));
          const own = kept === null ? -1 : page.commits.findIndex((c) => c.sha === kept);
          const lost = (wanted.size > 0 && at < 0) || (kept !== null && own < 0);
          if (lost && page.more && limit < MOST) continue;
          return () => this.replace(page, Math.max(this.rows().length, PAGE, at + 1 + PAGE / 2, own + 1), kept !== null && own < 0 && !page.more);
        }
      });
    } while (this.again);
  }

  /** La pagina dopo, se c'è e se non si sta già leggendo. Dopo un errore si riprova solo su richiesta. */
  async next(): Promise<void> {
    if (!this.more() || this.round || this.error() !== null) return;
    let moved = false;
    await this.run('next', async (signal) => {
      const page = await this.ask({ ref: this.scope(), skip: this.rows().length }, signal);
      return () => {
        moved = page.version !== this.version();
        if (moved) return;
        const added = this.lay(page.commits);
        this.rows.update((rows) => [...rows, ...added]);
        this.more.set(page.more);
      };
    });
    if (moved) await this.refresh();
  }

  retry(): void {
    this.error.set(null);
    void this.refresh();
  }

  stop(): void {
    this.round?.controller.abort();
    this.round = null;
    this.again = false;
    this.busy.set(false);
    this.forget();
  }

  private async run(kind: 'all' | 'next', work: (signal: AbortSignal) => Promise<() => void>): Promise<void> {
    this.round?.controller.abort();
    const round = this.round = { controller: new AbortController(), kind };
    this.busy.set(true);
    try {
      const apply = await work(round.controller.signal);
      if (this.round !== round) return;
      apply();
      this.error.set(null);
    } catch (error) {
      if (this.round !== round) return;
      const ref = this.scope();
      // Il server rifiuta solo un branch che non c'è: gli altri parametri sono nostri.
      if (ref !== null && error instanceof ApiError && error.code === 'invalid') {
        this.gone.set(ref);
        this.round = null;
        this.open(null);
        return;
      }
      this.error.set(error instanceof Error ? error.message : String(error));
      this.forget();
    } finally {
      if (this.round === round) { this.round = null; this.busy.set(false); }
    }
  }

  private lay(commits: readonly Commit[]): LogRow[] {
    let most = this.lanes();
    const rows = commits.map((commit) => {
      const lane = this.place(commit);
      if (lane.col >= most) most = lane.col + 1;
      for (const { to } of lane.bottom) if (to >= most) most = to + 1;
      return { commit, lane };
    });
    this.lanes.set(most);
    return rows;
  }

  /** count: quante righe tenere; le altre si rileggono scorrendo. */
  private replace(page: LogPage, count: number, vanished = false): void {
    if (page.trunk !== undefined) this.trunk = page.trunk;
    this.place = createLanes(this.trunk);
    this.lanes.set(1);
    const rows = this.lay(page.commits.slice(0, count));
    this.replacing?.(rows, vanished);
    this.rows.set(rows);
    this.more.set(page.more || page.commits.length > count);
    this.shallow.set(page.shallow);
    this.version.set(page.version);
    if (page.refs) this.refs.set(page.refs);
    this.loaded.set(true);
    clearTimeout(this.fading);
  }
}
