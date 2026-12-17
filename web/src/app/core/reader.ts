import { signal } from '@angular/core';

/** Prima di togliere dalla vista ciò che si sta sostituendo: quasi tutte le risposte arrivano prima, e nulla lampeggia. */
const PATIENCE_MS = 150;

export interface How<T> {
  /** Ciò che si vede resta fino alla risposta, e anche se la risposta è un errore: è una rilettura della stessa cosa. */
  keep?: boolean;
  /** Attesa prima di chiedere: scorrendo in fretta un elenco si legge solo dove ci si ferma. */
  wait?: number;
  same?: (before: T, after: T) => boolean;
}

/** Una lettura alla volta: chiederne un'altra annulla quella in corso, e una risposta in ritardo non conta più. */
export class Reader<T> {
  readonly value = signal<T | null>(null);
  readonly error = signal<string | null>(null);
  readonly busy = signal(false);
  private round: AbortController | null = null;

  async read(ask: (signal: AbortSignal) => Promise<T>, { keep = false, wait = 0, same }: How<T> = {}): Promise<void> {
    this.stop();
    const round = this.round = new AbortController();
    const current = () => this.round === round;
    this.busy.set(true);
    if (!keep) this.error.set(null);
    const late = keep ? undefined : setTimeout(() => { if (current()) this.value.set(null); }, PATIENCE_MS);
    try {
      if (wait) await new Promise((ok) => setTimeout(ok, wait));
      if (!current()) return;
      const answer = await ask(round.signal);
      if (!current()) return;
      const before = this.value();
      if (!(keep && before !== null && same?.(before, answer))) this.value.set(answer);
      this.error.set(null);
    } catch (error) {
      if (!current() || (keep && this.value() !== null)) return;
      this.value.set(null);
      this.error.set(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(late);
      if (current()) { this.round = null; this.busy.set(false); }
    }
  }

  clear(): void {
    this.stop();
    this.value.set(null);
    this.error.set(null);
  }

  /** Chi aspettava la risposta non la riceve più. */
  stop(): void {
    this.round?.abort();
    this.round = null;
    this.busy.set(false);
  }
}
