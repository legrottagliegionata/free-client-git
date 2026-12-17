import { Component, computed, DestroyRef, effect, inject, input, signal } from '@angular/core';
import { Hint } from './hint';
import { Icon } from './icon';

const SHOWN_MS = 1_800;

/** Copia un testo negli appunti e dice com'è andata. */
@Component({
  selector: 'app-copy',
  imports: [Hint, Icon],
  template: `
    <button type="button" class="button bare small" [class]="state()" [attr.aria-label]="label()" [appHint]="label()" (click)="copy()"><app-icon [name]="state() === 'done' ? 'check' : state() === 'failed' ? 'warn' : 'copy'" /></button>
    <span role="status" [class.unseen]="state() === 'ready'">{{ said() }}</span>
  `,
  styles: `
    :host { display: inline-flex; align-items: center; gap: 4px; }
    .done { color: var(--up); }
    .failed { color: var(--bad); }
    span { color: var(--muted); font-size: 12px; }
  `,
})
export class Copy {
  readonly text = input.required<string>();
  readonly label = input.required<string>();
  protected readonly state = signal<'ready' | 'done' | 'failed'>('ready');
  protected readonly said = computed(() => ({ ready: '', done: 'Copiato', failed: 'Copia non riuscita' })[this.state()]);
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
    // Ciò che era stato copiato non è più quello che si vede.
    effect(() => { this.text(); this.state.set('ready'); });
  }

  protected async copy(): Promise<void> {
    const text = this.text();
    let done = true;
    // Manca se la pagina non è servita in locale; il browser può anche rifiutare.
    try { await navigator.clipboard.writeText(text); } catch { done = false; }
    if (text !== this.text()) return;
    this.state.set(done ? 'done' : 'failed');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.state.set('ready'), SHOWN_MS);
  }
}
