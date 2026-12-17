import { Component, computed, input } from '@angular/core';
import type { Workspace } from '../../../../shared/api';
import { colorOf, initialsOf } from '../core/workspace-mark';

/** Quadratino con la sigla di un workspace; il nome si legge accanto. */
@Component({
  selector: 'app-workspace-mark',
  template: `{{ initials() }}`,
  host: { class: 'mark', 'aria-hidden': 'true', '[attr.data-color]': 'color()' },
})
export class WorkspaceMark {
  readonly workspace = input.required<Pick<Workspace, 'id' | 'name'>>();
  protected readonly color = computed(() => colorOf(this.workspace().id));
  protected readonly initials = computed(() => initialsOf(this.workspace().name));
}
