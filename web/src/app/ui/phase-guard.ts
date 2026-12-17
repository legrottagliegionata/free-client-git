import { afterRenderEffect, DestroyRef, inject, InjectionToken } from '@angular/core';

/** Per quanto, dopo un cambio di fase, una finestra ignora i comandi. I test che non riguardano questo lo azzerano. */
export const QUIET_MS = new InjectionToken<number>('QUIET_MS', { providedIn: 'root', factory: () => 500 });

/** Per quanto, dopo che delle righe si sono spostate, i loro pulsanti non rispondono: sotto il puntatore ce n'è un'altra. Al più quanto QUIET_MS. */
export const MOVED_MS = 200;

const ACTIVATING = new Set(['Enter', ' ', 'Escape']);
const CONTROLS = 'button, input, select, summary, a, label';

/**
 * Quando il contenuto di una finestra cambia fase, sotto il puntatore può comparire un pulsante che fa tutt'altro: il secondo
 * clic di un doppio clic, o un tasto tenuto premuto, non deve attivarlo. Finché la finestra è aperta si ignorano i comandi
 * cominciati prima del cambio o subito dopo, i clic ripetuti e i tasti che si ripetono, anche sullo sfondo. Dopo la chiusura, i
 * clic ripetuti ancora per un momento e i tasti che si ripetono finché non si lasciano: il fuoco è tornato al pulsante di partenza.
 * Da creare nel costruttore del componente che sta nella finestra.
 */
export class PhaseGuard {
  private readonly quiet = inject(QUIET_MS);
  // Tutti i tempi sono quelli degli eventi: una pagina occupata può gestire un gesto molto dopo che è stato fatto.
  private changedAt = performance.now();
  /** Quando è cominciato il gesto in corso: pressione del puntatore o di un tasto. */
  private began: number | null = null;

  /** phase: un valore diverso per ogni fase. */
  constructor(phase: () => unknown) {
    const changed = () => { this.changedAt = performance.now(); };
    afterRenderEffect({ read: () => {
      phase();
      changed();
      // I 500 ms si contano da quando la fase si vede, non da quando è pronta.
      requestAnimationFrame(changed);
    } });

    const life = new AbortController();
    // In cattura sul documento: prima dello sfondo, dei pulsanti e dell'Esc della finestra.
    const on = (type: string, listener: (event: Event) => void) => document.addEventListener(type, listener, { capture: true, signal: life.signal });
    const start = (event: Event) => { this.began = event.timeStamp; };
    // Il clic arriva subito dopo il rilascio: passato quello, il gesto è finito anche se non ha prodotto clic.
    const end = () => { setTimeout(() => { this.began = null; }); };
    on('pointerdown', start);
    on('pointerup', end);
    on('pointercancel', end);
    on('keyup', end);
    on('keydown', (event) => {
      const { key, repeat, target } = event as KeyboardEvent;
      if (!ACTIVATING.has(key) || (key !== 'Escape' && !(target as Element).matches?.(CONTROLS))) return;
      if (!repeat) start(event);
      if (repeat || !this.ready(event)) stop(event);
    });
    on('click', (event) => { if ((event as MouseEvent).detail > 1 || !this.ready(event)) stop(event); });

    inject(DestroyRef).onDestroy(() => {
      life.abort();
      const late = (event: MouseEvent) => { if (event.detail > 1) stop(event); };
      document.addEventListener('click', late, true);
      setTimeout(() => document.removeEventListener('click', late, true), this.quiet);
      const held = new AbortController();
      const after = (type: string, listener: (event: Event) => void) => document.addEventListener(type, listener, { capture: true, signal: held.signal });
      after('keydown', (event) => { if ((event as KeyboardEvent).repeat) stop(event); else held.abort(); });
      after('keyup', () => held.abort());
    });
  }

  /** Vero se il comando, dato con questo evento o adesso, riguarda ciò che si vede. */
  ready(event?: Event): boolean { return (this.began ?? event?.timeStamp ?? performance.now()) >= this.changedAt + this.quiet; }
}

function stop(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}
