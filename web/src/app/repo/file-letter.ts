import { Component, input } from '@angular/core';
import type { Tone } from '../ui/badge';

/** Lettera che dice che cosa è successo a un file: la parola intera sta nel nome accessibile di ciò che la contiene. */
@Component({
  selector: 'app-file-letter',
  template: `{{ letter() }}`,
  styles: `
    :host { display: grid; flex: none; place-items: center; width: 17px; height: 17px; border-radius: 4px; background: var(--neutral); color: var(--muted); font: 750 10px/1 var(--font); }
    :host([data-tone=mod]) { background: var(--mod-bg); color: var(--mod); }
    :host([data-tone=up]) { background: var(--up-bg); color: var(--up); }
    :host([data-tone=down]) { background: var(--down-bg); color: var(--down); }
    :host([data-tone=bad]) { background: var(--bad-bg); color: var(--bad); }
  `,
  host: { '[attr.data-tone]': 'tone()', 'aria-hidden': 'true' },
})
export class FileLetter {
  readonly letter = input.required<string>();
  readonly tone = input.required<Tone>();
}
