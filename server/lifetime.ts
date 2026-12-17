const SILENT_MS = 5 * 60_000;

export interface Presence {
  here(window: string): void;
  gone(window: string): void;
  count(): number;
}

/**
 * Finestre aperte, anche nascoste: ognuna dà un segno di vita al minuto e saluta quando si chiude.
 * Chi tace per 5 minuti è sparita senza salutare.
 */
export function createPresence(): Presence {
  const seen = new Map<string, number>();
  return {
    here(window) { seen.set(window, Date.now()); },
    gone(window) { seen.delete(window); },
    count() {
      const oldest = Date.now() - SILENT_MS;
      for (const [window, at] of seen) if (at < oldest) seen.delete(window);
      return seen.size;
    },
  };
}

/** check: ogni quanto si controlla; idle: attesa dopo l'ultima finestra; first: attesa se non se n'è mai vista una; wake: ritardo che indica una sospensione. */
export const TIMES = { check: 10_000, idle: 5 * 60_000, first: 10 * 60_000, wake: 60_000 };

export interface Lifetime {
  /** È stata chiesta una finestra nuova: il conto ricomincia. */
  opened(): void;
  close(): void;
}

/** Spegne il server avviato dall'icona quando non serve più: mai con una finestra aperta, un'operazione in corso o in coda, né appena dopo una sospensione. */
export function createLifetime(o: { windows(): number; jobs(): number; stop(): void }, times = TIMES): Lifetime {
  let last = Date.now();
  let since: number | null = last; // da quando non c'è nulla da aspettare
  let seen = false;
  const timer = setInterval(() => {
    const now = Date.now();
    // Durante la sospensione le finestre non potevano farsi sentire.
    const slept = now < last || now - last > times.check + times.wake;
    last = now;
    const windows = o.windows();
    if (windows > 0) seen = true;
    if (windows > 0 || o.jobs() > 0) { since = null; return; }
    if (slept || since === null) { since = now; return; }
    if (now - since < (seen ? times.idle : times.first)) return;
    clearInterval(timer);
    o.stop();
  }, times.check);
  return {
    opened() { since = null; },
    close() { clearInterval(timer); },
  };
}
