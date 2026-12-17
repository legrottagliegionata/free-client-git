import { Component, computed, input } from '@angular/core';
import { stateText, type StateLabel } from '../core/branch-state';
import { Badge } from '../ui/badge';
import { Icon } from '../ui/icon';

/** Stato di un branch. I due numeri di "divergente" hanno la loro icona; a chi ascolta si dice che cosa contano. */
@Component({
  selector: 'app-state-badge',
  imports: [Badge, Icon],
  template: `
    <app-badge [tone]="state().tone" [icon]="state().icon">
      @if (state().up === undefined) { {{ state().text }} } @else {
        <span class="unseen">{{ text() }}</span>
        <span class="pair" aria-hidden="true">{{ state().text }}<app-icon class="small" name="up" />{{ state().up }}<app-icon class="small" name="down" />{{ state().down }}</span>
      }
    </app-badge>
  `,
  styles: `:host { display: inline-flex; } .pair { display: inline-flex; align-items: center; gap: 2px; } .pair app-icon { width: 11px; height: 11px; margin-left: 2px; }`,
})
export class StateBadge {
  readonly state = input.required<StateLabel>();
  protected readonly text = computed(() => stateText(this.state()));
}
