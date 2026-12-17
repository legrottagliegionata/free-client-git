import { DestroyRef, inject, Service } from '@angular/core';

/**
 * Risposte lasciate aperte per seguire dal vivo un lavoro lungo. Il browser concede sei connessioni allo stesso indirizzo, in tutto tra le
 * finestre aperte, e ognuna ne usa già una per gli eventi: con una sola di più due finestre lasciano libere
 * quelle per tutto il resto. Tre finestre visibili, ognuna con un lavoro lungo, le occupano tutte finché uno non finisce.
 */
const MAX_OPEN = 1;

export interface Stream {
  /** Il lavoro continua, e da qui in poi lo si segue chiedendo al server ogni tanto. */
  close(): void;
  /** L'utente lo sta guardando. */
  seen(): boolean;
}

@Service()
export class Streams {
  private open: Stream[] = [];

  constructor() {
    const hidden = () => { if (document.visibilityState === 'hidden') for (const stream of [...this.open]) this.drop(stream); };
    document.addEventListener('visibilitychange', hidden);
    inject(DestroyRef).onDestroy(() => document.removeEventListener('visibilitychange', hidden));
  }

  /** Da chiamare quando il lavoro ha un identificativo con cui ritrovarlo. Restituisce la funzione da chiamare alla fine. */
  hold(stream: Stream): () => void {
    this.open.push(stream);
    while (this.open.length > MAX_OPEN) this.drop(this.open.find((s) => !s.seen()) ?? this.open[0]!);
    return () => { this.open = this.open.filter((s) => s !== stream); };
  }
  private drop(stream: Stream): void {
    this.open = this.open.filter((s) => s !== stream);
    stream.close();
  }
}
