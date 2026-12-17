import { DestroyRef, inject, signal } from '@angular/core';
import { QUIET_MS } from './phase-guard';

/** Da quanto una riga spostata deve essere ferma sotto il puntatore perché un clic sul suo pulsante valga. Al più quanto QUIET_MS. */
const STILL_MS = 300;
/**
 * Chi clicca una riga dopo l'altra tenendo fermo il puntatore sa che la successiva sale: gli basta questo, contato dal clic prima.
 * Più di un doppio clic, che deve valere uno.
 */
const AGAIN_MS = 250;
/** Oltre, il puntatore si è mosso: un tremolio della mano no. */
const JITTER_PX = 3;

/** outer, own: quando la riga si è spostata l'ultima volta, per qualcosa arrivato da fuori o solo per un clic dell'utente in questo elenco. */
interface Row { where: number; name: string; outer: number; own: number }

/**
 * Da quando ogni riga di un elenco sta dov'è sullo schermo. Un clic deciso su una riga può arrivare quando al suo posto ce n'è già
 * un'altra: non vale finché quella nuova non è lì da un po'. Quante volte si clicca non conta. Da creare in un costruttore.
 */
export class Stillness {
  private readonly quiet = Math.min(STILL_MS, inject(QUIET_MS));
  private readonly again = Math.min(AGAIN_MS, this.quiet);
  private rows = new Map<string, Row>();
  private top: number | null = null;
  /** L'ultimo clic che è valso, e le righe cliccate che sono ancora nell'elenco. */
  private last = { at: -Infinity, x: 0, y: 0 };
  private taken: string[] = [];
  private readonly clock = signal(0);
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** step: di quanto può scendere tutto l'elenco per ogni riga tolta, se questa passa in uno che gli sta sopra. */
  constructor(private readonly step = 0) { inject(DestroyRef).onDestroy(() => clearTimeout(this.timer)); }

  /**
   * Dopo ogni disegno che può averle spostate. top: dove comincia l'elenco sullo schermo; where: distanza di ogni riga da lì;
   * name: che cos'è, se key dice anche dove sta.
   */
  placed(top: number, rows: Iterable<readonly [key: string, where: number, name?: string]>): void {
    const now = performance.now();
    const list = [...rows].map(([key, where, name = key]) => ({ key, where, name }));
    const first = this.top === null;
    const shift = this.top === null ? 0 : Math.abs(top - this.top);
    const gone = this.onlyTaken(list.map((r) => r.name));
    const own = gone.length > 0 && shift <= gone.length * this.step + 1;
    const outers = new Map([...this.rows.values()].map((r) => [r.name, r.outer]));
    let moved = false;
    this.rows = new Map(list.map(({ key, where, name }): [string, Row] => {
      if (first) return [key, { where, name, outer: -Infinity, own: -Infinity }];
      const before = this.rows.get(key);
      // Di due righe uguali non si sa quale se n'è andata: quella rimasta vale come spostata.
      if (before && before.where === where && shift < 1 && !(own && gone.includes(name))) return [key, before];
      moved = true;
      return [key, own ? { where, name, outer: outers.get(name) ?? now, own: now } : { where, name, outer: now, own: -Infinity }];
    }));
    this.top = top;
    for (const name of own ? gone : []) this.taken.splice(this.taken.indexOf(name), 1);
    this.taken = this.taken.filter((name) => list.some((r) => r.name === name));
    if (moved) this.tick();
  }
  /** Le righe sparite, se sono solo tra quelle cliccate e per il resto l'elenco è lo stesso; altrimenti nessuna. */
  private onlyTaken(names: readonly string[]): string[] {
    const left = [...this.taken];
    const gone: string[] = [];
    let n = 0;
    for (const { name } of this.rows.values()) {
      if (names[n] === name) { n++; continue; }
      const at = left.indexOf(name);
      if (at < 0) return [];
      gone.push(...left.splice(at, 1));
    }
    return n === names.length ? gone : [];
  }

  /** L'utente ha fatto scorrere l'elenco: ciò che c'è sotto il puntatore lo ha scelto lui. */
  scrolled(top: number): void { if (this.top !== null) this.top = top; }

  ready(key: string, event: MouseEvent): boolean {
    if (this.quiet === 0) return true;
    const row = this.rows.get(key);
    const at = event.timeStamp;
    if (!row || at - row.outer < this.quiet) return false;
    if (at - row.own >= this.quiet) return true;
    const { x, y } = this.last;
    return at - this.last.at >= this.again && Math.abs(event.clientX - x) <= JITTER_PX && Math.abs(event.clientY - y) <= JITTER_PX;
  }
  /** Il clic è valso, e le righe con questi nomi se ne andranno. */
  accepted(names: readonly string[], event: MouseEvent): void {
    this.last = { at: event.timeStamp, x: event.clientX, y: event.clientY };
    this.taken.push(...names.filter((name) => !this.taken.includes(name)));
  }

  /** Il pulsante di questa riga non vale ancora, e si deve vedere. Da leggere in un template. */
  waits(key: string): boolean { this.clock(); return this.left(this.rows.get(key)) > 0; }
  private left(row: Row | undefined): number {
    if (!row || this.quiet === 0) return 0;
    const now = performance.now();
    return Math.max(row.outer + this.quiet - now, now - row.own < this.quiet ? this.last.at + this.again - now : 0);
  }
  private tick(): void {
    this.clock.update((n) => n + 1);
    clearTimeout(this.timer);
    const left = [...this.rows.values()].map((row) => this.left(row)).filter((ms) => ms > 0);
    if (left.length) this.timer = setTimeout(() => this.tick(), Math.min(...left) + 1);
  }
}
