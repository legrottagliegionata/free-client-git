import { Component, computed, inject, input } from '@angular/core';
import type { Workspace } from '../../../../shared/api';
import { Store } from '../core/store';
import { initialsOf } from '../core/workspace-mark';

/** Quadratino con la sigla di un workspace; il nome si legge accanto. */
@Component({
  selector: 'app-workspace-mark',
  template: `{{ initials() }}`,
  host: { class: 'mark', 'aria-hidden': 'true', '[attr.data-color]': 'shade()' },
})
export class WorkspaceMark {
  private readonly store = inject(Store);
  readonly workspace = input.required<Pick<Workspace, 'id' | 'name'>>();
  /** Solo per un workspace che non c'è ancora: gli altri hanno il proprio. */
  readonly color = input<number>();
  protected readonly shade = computed(() => this.color() ?? this.store.colors().get(this.workspace().id) ?? 0);
  protected readonly initials = computed(() => initialsOf(this.workspace().name));
}
