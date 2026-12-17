import { computed, DestroyRef, Directive, ElementRef, inject, input, OnInit, signal } from '@angular/core';

/** Righe in più, sopra e sotto quelle visibili, già pronte quando si scorre. */
const SPARE = 12;
/** La finestra si sposta a blocchi: non si ridisegna a ogni riga che passa. */
const BLOCK = 6;

export interface Range { first: number; last: number }

/** Quali righe di un elenco lungo servono nella pagina: quelle visibili e poche altre. Le altezze sono note prima di disegnare. */
export class RowWindow {
  readonly top = signal(0);
  readonly height = signal(0);
  readonly width = signal(0);

  /** offset: distanza di una riga dall'inizio; per count dà l'altezza totale. */
  constructor(private readonly count: () => number, private readonly offset: (index: number) => number) {}

  offsetOf(index: number): number { return this.offset(index); }

  readonly total = computed(() => this.offset(this.count()));
  /** Da first compresa a last esclusa. */
  readonly range = computed<Range>(() => {
    const count = this.count();
    const first = Math.max(0, this.at(this.top()) - SPARE);
    const last = this.at(this.top() + this.height()) + 1 + SPARE;
    return { first: Math.min(count, Math.floor(first / BLOCK) * BLOCK), last: Math.min(count, Math.ceil(last / BLOCK) * BLOCK) };
  }, { equal: (a, b) => a.first === b.first && a.last === b.last });
  readonly start = computed(() => this.offset(this.range().first));

  /** La riga che si trova a questa distanza dall'inizio. */
  at(distance: number): number {
    let [low, high] = [0, Math.max(0, this.count() - 1)];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.offset(middle) <= distance) low = middle; else high = middle - 1;
    }
    return low;
  }

  /** Quante righe intere si vedono insieme. */
  page(): number { return Math.max(1, this.at(this.top() + this.height()) - this.at(this.top()) - 1); }

  /** Dove scorrere perché la riga si veda per intero; null se si vede già. */
  reveal(index: number): number | null {
    const [from, to] = [this.offset(index), this.offset(index + 1)];
    if (from < this.top()) return from;
    return to > this.top() + this.height() ? Math.max(0, to - this.height()) : null;
  }
}

/** Elemento che scorre le righe di una RowWindow: ne segue posizione e altezza. */
@Directive({ selector: '[appWindow]' })
export class WindowScroller implements OnInit {
  readonly appWindow = input.required<RowWindow>();
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly destroyed = inject(DestroyRef);

  ngOnInit(): void {
    const scrolled = () => this.appWindow().top.set(this.element.scrollTop);
    const measure = () => {
      this.appWindow().height.set(this.element.clientHeight);
      this.appWindow().width.set(this.element.clientWidth);
    };
    // Subito: l'osservatore avvisa solo al prossimo disegno, e nel frattempo le misure sarebbero inventate.
    measure();
    const observer = new ResizeObserver(measure);
    this.element.addEventListener('scroll', scrolled, { passive: true });
    observer.observe(this.element);
    this.destroyed.onDestroy(() => { this.element.removeEventListener('scroll', scrolled); observer.disconnect(); });
  }

  /** Subito, anche prima dell'evento di scorrimento: la pagina disegna già le righe giuste. */
  scrollTo(top: number): void {
    this.element.scrollTop = top;
    this.appWindow().top.set(this.element.scrollTop);
  }
  scrollToRow(index: number): void {
    const top = this.appWindow().reveal(index);
    if (top !== null) this.scrollTo(top);
  }
}
