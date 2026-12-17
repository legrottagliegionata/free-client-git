import { Overlay, type ConnectedPosition, type OverlayRef } from '@angular/cdk/overlay';
import { ComponentPortal } from '@angular/cdk/portal';
import { afterNextRender, Component, DestroyRef, Directive, effect, ElementRef, inject, Injector, input, signal, untracked } from '@angular/core';

const OPEN_MS = 450;
const CLOSE_MS = 120;
const GAP = 6;
/** Dopo un'attivazione il fuoco può tornare sull'elemento, per esempio se la sua riga si è spostata: il suggerimento no. */
const ACTIVATED_MS = 300;
/** Portare in vista un elemento appena raggiunto da tastiera fa scorrere ciò che lo contiene. */
const ARRIVAL_MS = 100;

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
 * Suggerimento al passaggio del mouse o con il fuoco da tastiera. Lo chiudono Esc, l'attivazione dell'elemento e lo
 * scorrimento di ciò che lo contiene; se il testo cambia mentre è aperto, si aggiorna. È solo per chi guarda lo schermo:
 * ciò che dice deve stare anche nel nome o nella descrizione accessibile dell'elemento.
 */
@Directive({
  selector: '[appHint]',
  host: {
    '(mouseenter)': 'later()', '(mouseleave)': 'leave()', '(focusin)': 'focused($event)', '(focusout)': 'close()', '(pointerdown)': 'close()', '(click)': 'activated()',
  },
})
export class Hint {
  readonly appHint = input.required<string>();
  readonly hintSide = input<'below' | 'right'>('below');
  private readonly overlay = inject(Overlay);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private shown: OverlayRef | null = null;
  private panel: HintPanel | null = null;
  private openedAt = 0;
  /** Aperto dal fuoco da tastiera: solo allora chi preme Esc lo fa per il suggerimento, e non per ciò che sta sotto. */
  private byKeyboard = false;
  private activatedAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.close());
    effect(() => {
      const text = this.appHint();
      untracked(() => this.update(text));
    });
  }

  protected later(): void { this.after(OPEN_MS, () => this.open()); }
  /** Un momento di attesa, perché il puntatore possa passare sul suggerimento. */
  protected leave(): void { this.after(CLOSE_MS, () => this.close()); }
  protected focused(event: FocusEvent): void {
    if (Date.now() - this.activatedAt > ACTIVATED_MS && (event.target as HTMLElement).matches(':focus-visible')) this.open(true);
  }
  protected activated(): void {
    this.activatedAt = Date.now();
    this.close();
  }

  protected close(): void {
    clearTimeout(this.timer);
    document.removeEventListener('keydown', this.escape, true);
    document.removeEventListener('scroll', this.scrolled, true);
    this.shown?.dispose();
    this.shown = null;
    this.panel = null;
  }

  /** In cattura: con il suggerimento aperto da tastiera un dialogo lì sotto si chiude solo con l'Esc successivo. */
  private readonly escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    if (this.byKeyboard) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.close();
  };

  private readonly scrolled = (event: Event): void => {
    if (!(event.target as Node).contains(this.element.nativeElement)) return;
    if (Date.now() - this.openedAt < ARRIVAL_MS) this.shown?.updatePosition(); else this.close();
  };

  private update(text: string): void {
    if (!this.panel) return;
    if (!text) { this.close(); return; }
    this.panel.text.set(text);
    // Solo quando il testo nuovo è nella pagina se ne conoscono le misure.
    afterNextRender({ read: () => this.shown?.updatePosition() }, { injector: this.injector });
  }

  private after(ms: number, then: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(then, ms);
  }

  private open(byKeyboard = false): void {
    clearTimeout(this.timer);
    if (this.shown || !this.appHint()) return;
    this.byKeyboard = byKeyboard;
    const positionStrategy = this.overlay.position().flexibleConnectedTo(this.element).withPush(true).withViewportMargin(8)
      .withPositions(this.hintSide() === 'right' ? right : below);
    const shown = this.shown = this.overlay.create({ positionStrategy, scrollStrategy: this.overlay.scrollStrategies.close() });
    shown.detachments().subscribe(() => { if (this.shown === shown) this.close(); });
    this.panel = shown.attach(new ComponentPortal(HintPanel)).instance;
    this.panel.text.set(this.appHint());
    this.openedAt = Date.now();
    document.addEventListener('keydown', this.escape, true);
    document.addEventListener('scroll', this.scrolled, true);
    shown.overlayElement.addEventListener('mouseenter', () => clearTimeout(this.timer));
    shown.overlayElement.addEventListener('mouseleave', () => this.leave());
  }
}
