import { Component, computed, inject, input } from '@angular/core';
import type { GroupAction, GroupRow } from '../../../../shared/api';
import { shortRef } from '../core/branch-state';
import { titleOf } from '../core/repos';
import { Store } from '../core/store';
import { Icon } from '../ui/icon';
import { WORDS } from './run-names';

/** Di che cosa parla una riga della finestra: repository e branch, e nell'anteprima anche la destinazione. Occupa due colonne della griglia. */
@Component({
  selector: 'app-target-title',
  imports: [Icon],
  template: `
    <span class="what"><span class="name">{{ title().name }}</span> @if (title().place) { <span class="place">{{ title().place }}</span> }</span>
    @if (row().target.ref; as ref) {
      <span class="route">
        <span class="mono">{{ short(ref) }}</span>
        @if (!brief() && row().destination) { <span class="to"><app-icon class="small" [name]="action() === 'pull' ? 'left' : 'right'" /><span class="unseen">{{ direction() }}</span><span class="mono">{{ row().destination }}</span></span> }
      </span>
    }
  `,
  styles: `
    :host { display: contents; }
    .what { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .name { font-weight: 600; }
    .place { margin-left: .35em; color: var(--faint); }
    /* Branch e destinazione, uno sotto l'altro, non si tagliano mai: se sono lunghi vanno a capo. */
    .route { display: grid; gap: 1px; min-width: 0; }
    .route .mono { min-width: 0; overflow-wrap: anywhere; }
    .to { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .to app-icon { margin-right: -2px; color: var(--faint); }
    .to .mono { color: var(--accent); }
  `,
})
export class TargetTitle {
  private readonly store = inject(Store);
  readonly ws = input.required<string>();
  readonly action = input.required<GroupAction>();
  readonly row = input.required<GroupRow>();
  /** Solo il branch: la destinazione si legge altrove nella riga. */
  readonly brief = input(false);
  protected readonly short = shortRef;
  protected readonly direction = computed(() => WORDS[this.action()].direction);
  protected readonly title = computed(() => titleOf(this.store.reposOf(this.ws()), this.row().target.repo));
}
