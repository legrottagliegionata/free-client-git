import { Component, computed, input, viewChildren } from '@angular/core';
import { Badge } from '../ui/badge';
import { Empty } from '../ui/empty';
import { FileList } from './file-list';
import type { RepoView } from './repo-view';

/** I file modificati del repository, fuori e dentro lo stage. Per ora si guardano soltanto. */
@Component({
  selector: 'app-changes',
  imports: [Badge, Empty, FileList],
  template: `
    @for (group of groups(); track group.key) {
      <h2>{{ group.title }}<app-badge>{{ group.files.length }}</app-badge></h2>
      <app-file-list [files]="group.files" [label]="group.title" [chosen]="view().file()?.key ?? null" (choose)="view().choose($event)" />
    } @empty {
      <app-empty class="compact" icon="check" heading="Nessuna modifica"><p>{{ view().unborn() ? 'I file che aggiungi al repository compariranno qui.' : 'I file sono uguali all’ultimo commit.' }}</p></app-empty>
    }
  `,
  styles: `
    :host { display: flex; flex: 1; flex-direction: column; min-height: 0; padding: 0 10px 10px; }
    h2 { display: flex; flex: none; align-items: center; gap: 7px; height: 34px; padding: 0 2px; font-size: 12.5px; }
    app-file-list + h2 { margin-top: 6px; }
    app-file-list { flex: 0 1 auto; }
    app-empty { flex: 1; }
  `,
})
export class Changes {
  readonly view = input.required<RepoView>();
  private readonly lists = viewChildren(FileList);
  protected readonly groups = computed(() => {
    const { unstaged, staged } = this.view().changes();
    return [{ key: 'unstaged', title: 'Non in stage', files: unstaged }, { key: 'staged', title: 'In stage', files: staged }].filter((g) => g.files.length);
  });

  focus(): void { this.lists()[0]?.focus(); }
}
