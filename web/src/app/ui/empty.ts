import { Component, input } from '@angular/core';
import { Icon, type IconName } from './icon';

/** Stato vuoto: dice perché non c'è nulla e che cosa si può fare. */
@Component({
  selector: 'app-empty',
  imports: [Icon],
  template: `
    <span class="picture"><app-icon class="large" [name]="icon()" /></span>
    <h2 [attr.aria-level]="level()">{{ heading() }}</h2>
    <ng-content />
  `,
  styles: `
    :host { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; padding: 24px; color: var(--muted); text-align: center; text-wrap: balance; }
    .picture { display: grid; place-items: center; width: 48px; height: 48px; margin-bottom: 8px; border-radius: 14px; background: var(--neutral); color: var(--faint); }
    :host(.raised) .picture { background: var(--panel); box-shadow: var(--shadow), 0 0 0 1px var(--line); }
    h2 { color: var(--text); font-size: 14px; }
    :host(.compact) { padding: 28px 18px; font-size: 12px; }
    :host(.compact) .picture { width: 38px; height: 38px; border-radius: 11px; }
    :host(.compact) h2 { font-size: 13px; }
  `,
})
export class Empty {
  readonly icon = input.required<IconName>();
  readonly heading = input.required<string>();
  /** Livello del titolo, quando non è 2: 1 se lo stato vuoto è tutta la pagina. */
  readonly level = input<number>();
}
