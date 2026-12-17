import { Component, computed, input, output } from '@angular/core';

const STEP = 16;

/**
 * Separatore tra due riquadri: si trascina o si sposta con le frecce. value è la misura del riquadro che lo segue, a destra o
 * sotto, quindi cresce andando verso l'altro. Doppio clic, o Invio, rimette la misura di partenza.
 */
@Component({
  selector: 'app-splitter',
  template: `<span></span>`,
  styles: `
    :host { position: relative; z-index: 2; display: block; flex: none; background: var(--line); touch-action: none; }
    :host([aria-orientation=vertical]) { width: 1px; cursor: col-resize; }
    :host([aria-orientation=horizontal]) { height: 1px; cursor: row-resize; }
    /* La parte che si prende è più larga della linea. */
    span { position: absolute; }
    :host([aria-orientation=vertical]) span { inset: 0 -4px; }
    :host([aria-orientation=horizontal]) span { inset: -4px 0; }
    :host(:hover), :host(.held) { background: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    :host(:focus-visible) { outline-offset: 0; }
  `,
  host: {
    role: 'separator', tabindex: '0', '[attr.aria-orientation]': 'direction()', '[attr.aria-label]': 'label()', '[class.held]': 'held !== null',
    '[attr.aria-valuenow]': 'now()', '[attr.aria-valuemin]': 'min()', '[attr.aria-valuemax]': 'max()',
    '(pointerdown)': 'hold($event)', '(pointermove)': 'drag($event)', '(pointerup)': 'drop()', '(pointercancel)': 'drop()', '(dblclick)': 'moved.emit(null)', '(keydown)': 'key($event)',
  },
})
export class Splitter {
  /** Come nella specifica ARIA è la direzione della linea: vertical divide a sinistra e a destra. */
  readonly direction = input.required<'vertical' | 'horizontal'>();
  readonly label = input.required<string>();
  readonly value = input.required<number>();
  readonly min = input.required<number>();
  readonly max = input.required<number>();
  /** Nuova misura; null per quella di partenza. */
  readonly moved = output<number | null>();
  protected readonly now = computed(() => Math.round(this.value()));
  protected held: { at: number; value: number } | null = null;

  private readonly place = (event: PointerEvent) => (this.direction() === 'vertical' ? event.clientX : event.clientY);

  protected hold(event: PointerEvent): void {
    if (event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.held = { at: this.place(event), value: this.value() };
  }

  protected drag(event: PointerEvent): void {
    if (this.held) this.move(this.held.value + this.held.at - this.place(event));
  }

  protected drop(): void { this.held = null; }

  protected key(event: KeyboardEvent): void {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const [more, less] = this.direction() === 'vertical' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    const to = { [more]: this.value() + STEP, [less]: this.value() - STEP, Home: this.min(), End: this.max() }[event.key];
    if (to === undefined && event.key !== 'Enter') return;
    event.preventDefault();
    if (to === undefined) this.moved.emit(null); else this.move(to);
  }

  private move(to: number): void {
    const value = Math.round(Math.min(this.max(), Math.max(this.min(), to)));
    if (value !== this.value()) this.moved.emit(value);
  }
}
