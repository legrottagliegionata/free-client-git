import { Component, computed, input } from '@angular/core';
import type { Mark, MarkKind } from '../core/repos';
import { Badge, type Tone } from '../ui/badge';
import type { IconName } from '../ui/icon';

const LOOK: Record<MarkKind, { tone: Tone; icon: IconName }> = {
  op: { tone: 'bad', icon: 'warn' },
  push: { tone: 'up', icon: 'up' },
  pull: { tone: 'down', icon: 'down' },
  dirty: { tone: 'mod', icon: 'edit' },
  other: { tone: 'up', icon: 'branch' },
  stash: { tone: 'stash', icon: 'stash' },
};

/** Contatori di un repository o di un workspace: per chi usa un lettore di schermo li descrive l'etichetta dell'elemento che li contiene. */
@Component({
  selector: 'app-marks',
  imports: [Badge],
  template: `
    @for (mark of shown(); track mark.kind) { <app-badge [tone]="look[mark.kind].tone" [icon]="look[mark.kind].icon" [attr.data-kind]="mark.kind">{{ mark.text }}</app-badge> }
    @if (hidden()) { <app-badge>+{{ hidden() }}</app-badge> }
  `,
  styles: `:host { display: inline-flex; flex: none; gap: 4px; } :host(:empty) { display: none; }`,
})
export class Marks {
  readonly marks = input.required<readonly Mark[]>();
  /** Quanti al massimo: degli altri si dice solo il numero. */
  readonly max = input(Infinity);
  protected readonly look = LOOK;
  protected readonly shown = computed(() => (this.marks().length > this.max() ? this.marks().slice(0, this.max() - 1) : this.marks()));
  protected readonly hidden = computed(() => this.marks().length - this.shown().length);
}
