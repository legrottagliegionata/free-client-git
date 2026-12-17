import { Overlay, type ConnectedPosition, type OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { Component, DestroyRef, Directive, ElementRef, inject, input, signal } from '@angular/core';

const OPEN_MS = 450;
const CLOSE_MS = 120;
const GAP = 6;

@Component({ selector: 'app-hint', template: `{{ text() }}`, host: { class: 'hint', 'aria-hidden': 'true' } })
class HintPanel {
  readonly text = signal('');
}

const below: ConnectedPosition[] = [
  { originX: 'center', originY: 'bottom', overlayX: 'center', overlayY: 'top', offsetY: GAP },
  { originX: 'center', originY: 'top', overlayX: 'center', overlayY: 'bottom', offsetY: -GAP },
];
const right: ConnectedPosition[] = [
  { originX: 'end', originY: 'center', overlayX: 'start', overlayY: 'center', offsetX: GAP },
  ...below,
];

/**
 * Suggerimento al passaggio del mouse o con il fuoco da tastiera; Esc lo chiude. È solo per chi guarda lo schermo:
 * ciò che dice deve stare anche nel nome o nella descrizione accessibile dell'elemento.
 */
@Directive({
  selector: '[appHint]',
  host: {
    '(mouseenter)': 'later()', '(mouseleave)': 'leave()', '(focusin)': 'focused($event)', '(focusout)': 'close()', '(pointerdown)': 'close()',
  },
})
export class Hint {
  readonly appHint = input.required<string>();
  readonly hintSide = input<'below' | 'right'>('below');
  private readonly overlay = inject(Overlay);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private shown: OverlayRef | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() { inject(DestroyRef).onDestroy(() => this.close()); }

  protected later(): void { this.after(OPEN_MS, () => this.open()); }
  /** Un momento di attesa, perché il puntatore possa passare sul suggerimento. */
  protected leave(): void { this.after(CLOSE_MS, () => this.close()); }
  protected focused(event: FocusEvent): void { if ((event.target as HTMLElement).matches(':focus-visible')) this.open(); }

  protected close(): void {
    clearTimeout(this.timer);
    document.removeEventListener('keydown', this.escape);
    this.shown?.dispose();
    this.shown = null;
  }
  private readonly escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') this.close(); };

  private after(ms: number, then: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(then, ms);
  }

  private open(): void {
    clearTimeout(this.timer);
    if (this.shown || !this.appHint()) return;
    const positionStrategy = this.overlay.position().flexibleConnectedTo(this.element).withPush(true).withViewportMargin(8)
      .withPositions(this.hintSide() === 'right' ? right : below);
    const shown = this.shown = this.overlay.create({ positionStrategy, scrollStrategy: this.overlay.scrollStrategies.close() });
    shown.detachments().subscribe(() => { if (this.shown === shown) this.close(); });
    shown.attach(new ComponentPortal(HintPanel)).instance.text.set(this.appHint());
    document.addEventListener('keydown', this.escape);
    shown.overlayElement.addEventListener('mouseenter', () => clearTimeout(this.timer));
    shown.overlayElement.addEventListener('mouseleave', () => this.leave());
  }
}
