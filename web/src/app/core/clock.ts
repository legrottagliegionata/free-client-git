import { DestroyRef, inject, Service, signal } from '@angular/core';

const TICK_MS = 30_000;
const UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]];
const past = new Intl.RelativeTimeFormat('it', { numeric: 'always' });

/** Quanto tempo fa, in parole: "4 minuti fa", o "poco fa" sotto il minuto. */
export function ago(at: number, now: number): string {
  const elapsed = now - at;
  const [unit, size] = UNITS.find(([, ms]) => elapsed >= ms) ?? [];
  return unit ? past.format(-Math.floor(elapsed / size!), unit) : 'poco fa';
}

/** Durata in minuti, o meno. */
export function lasting(from: number, now: number): string {
  const minutes = Math.floor((now - from) / 60_000);
  return minutes < 1 ? 'meno di un minuto' : minutes === 1 ? '1 minuto' : `${minutes} minuti`;
}

/** L'ora per i testi del tipo "4 minuti fa", che così non restano fermi. */
@Service()
export class Clock {
  readonly now = signal(Date.now());
  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), TICK_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}
