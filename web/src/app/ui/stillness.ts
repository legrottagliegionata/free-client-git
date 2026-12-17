import { inject } from '@angular/core';
import { QUIET_MS } from './phase-guard';

/** Da quanto una riga deve essere ferma sotto il puntatore perché un clic sul suo pulsante valga. Al più quanto QUIET_MS. */
const STILL_MS = 300;

/**
 * Da quando ogni riga di un elenco sta dov'è sullo schermo. Un clic deciso su una riga può arrivare quando al suo posto ce n'è già
 * un'altra: non vale finché quella nuova non è lì da un po'. Quante volte si clicca non conta. Da creare in un costruttore.
 */
export class Stillness {
  private readonly quiet = Math.min(STILL_MS, inject(QUIET_MS));
  private rows = new Map<string, { at: number; where: number }>();
  private top: number | null = null;

  /** Dopo ogni disegno che può averle spostate. top: dove comincia l'elenco sullo schermo; where: distanza di ogni riga da lì. */
  placed(top: number, rows: Iterable<readonly [key: string, where: number]>): void {
    const now = performance.now();
    const first = this.top === null;
    const shifted = this.top !== null && Math.abs(top - this.top) >= 1;
    const next = new Map<string, { at: number; where: number }>();
    for (const [key, where] of rows) {
      const before = this.rows.get(key);
      next.set(key, { where, at: first ? -Infinity : before && before.where === where && !shifted ? before.at : now });
    }
    this.rows = next;
    this.top = top;
  }
  /** L'utente ha fatto scorrere l'elenco: ciò che c'è sotto il puntatore lo ha scelto lui. */
  scrolled(top: number): void { if (this.top !== null) this.top = top; }

  ready(key: string, event: Event): boolean { return this.quiet === 0 || event.timeStamp - (this.rows.get(key)?.at ?? Infinity) >= this.quiet; }
}
