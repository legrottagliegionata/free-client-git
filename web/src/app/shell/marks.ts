import { Component, input } from '@angular/core';
import type { Mark } from '../core/repos';

/** Segni come ↑3 ±2: per chi usa un lettore di schermo li descrive l'etichetta dell'elemento che li contiene. */
@Component({
  selector: 'app-marks',
  template: `@for (mark of marks(); track mark.text) { <span [class]="mark.kind" [title]="mark.title">{{ mark.text }}</span> }`,
  host: { class: 'marks' },
})
export class Marks {
  readonly marks = input.required<readonly Mark[]>();
}
