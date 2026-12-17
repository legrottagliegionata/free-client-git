import { Component, input, model } from '@angular/core';
import { Badge, type Tone } from './badge';
import { Icon, type IconName } from './icon';

/** tone: colore del numero, se ha un significato come nei contatori. */
export interface Segment { key: string; label: string; icon?: IconName; count?: number; tone?: Tone }

let groups = 0;

/** Selettore a segmenti: una scelta tra poche. Sono pulsanti di opzione veri, quindi frecce e lettore di schermo funzionano da soli. */
@Component({
  selector: 'app-segments',
  imports: [Badge, Icon],
  template: `
    @for (option of options(); track option.key) {
      <label>
        <input type="radio" class="unseen" [name]="group" [checked]="option.key === value()" (change)="value.set(option.key)">
        @if (option.icon; as name) { <app-icon [name]="name" /> }
        <span>{{ option.label }}</span>
        @if (option.count !== undefined) { <app-badge [tone]="option.tone ?? 'neutral'">{{ option.count }}</app-badge> }
      </label>
    }
  `,
  styles: `
    :host { display: inline-flex; padding: 3px; border-radius: 9px; background: var(--neutral); }
    label { position: relative; display: flex; flex: 1; align-items: center; justify-content: center; gap: 6px; height: 26px; padding: 0 12px; border-radius: 7px; color: var(--muted); font-weight: 600; white-space: nowrap; cursor: pointer; }
    label:hover { color: var(--text); }
    label:has(:checked) { background: var(--panel); color: var(--text); box-shadow: var(--shadow-segment); }
    label:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 1px; }
  `,
  host: { role: 'radiogroup', '[attr.aria-label]': 'label()' },
})
export class Segments {
  readonly label = input.required<string>();
  readonly options = input.required<readonly Segment[]>();
  readonly value = model.required<string>();
  protected readonly group = `segments-${++groups}`;
}
