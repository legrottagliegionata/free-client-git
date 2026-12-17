import { Component, computed, inject } from '@angular/core';
import { plural } from '../core/repos';
import { Store } from '../core/store';
import { Icon } from '../ui/icon';

/** Riga in fondo: stato del server, lettura in corso, numeri del workspace, fetch automatico. */
@Component({
  selector: 'app-status-bar',
  imports: [Icon],
  template: `
    <span><span class="dot" [class.off]="store.offline()" [class.busy]="store.refreshing() && !store.offline()"></span>{{ state() }}</span>
    <span>{{ count() }}</span>
    <span class="grow"></span>
    <span><app-icon class="small" name="sync" />{{ fetching() }}</span>
  `,
  styles: `
    :host { display: flex; flex: none; align-items: center; gap: 16px; height: 26px; padding: 0 12px; border-top: 1px solid var(--line); background: var(--chrome); color: var(--muted); font-size: 11.5px; white-space: nowrap; }
    span { display: flex; align-items: center; gap: 6px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ready); }
    .dot.busy { background: var(--accent); }
    .dot.off { background: var(--bad); }
  `,
})
export class StatusBar {
  protected readonly store = inject(Store);
  protected readonly state = computed(() => (this.store.offline() ? 'Non collegato' : this.store.refreshing() ? 'Lettura in corso' : 'Pronto'));
  protected readonly count = computed(() => {
    if (!this.store.loaded()) return '';
    const repos = this.store.repos();
    const worktrees = repos.filter((r) => r.main !== null).length;
    return [`${repos.length - worktrees} repository`, ...(worktrees ? [plural(worktrees, 'worktree', 'worktree')] : [])].join(', ');
  });
  protected readonly fetching = computed(() => {
    const minutes = this.store.active()?.autoFetchMinutes ?? null;
    return minutes === null ? 'Fetch automatico spento' : `Fetch automatico ogni ${plural(minutes, 'minuto', 'minuti')}`;
  });
}
