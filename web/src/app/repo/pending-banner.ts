import { Component, computed, inject, input, output } from '@angular/core';
import type { RepoStatus } from '../../../../shared/api';
import { Ops } from '../core/ops';
import { Busy } from '../ui/busy';
import { Icon } from '../ui/icon';
import type { RepoView } from './repo-view';

/** Un merge, un rebase, un cherry-pick o un revert rimasto a metà: come si chiama, che cosa manca e che cosa si può fare da qui. */
@Component({
  selector: 'app-pending-banner',
  imports: [Busy, Icon],
  template: `
    <app-icon name="warn" />
    <div class="grow"><p class="title">{{ title() }}</p><p>{{ text() }}@if (command(); as it) { Poi dal terminale: <code>git {{ it }} --continue</code> per proseguire, <code>git {{ it }} --abort</code> per tornare a prima. }</p></div>
    @if (conflicts()) { <button type="button" class="button small" [appBusy]="opened()" (click)="tool()"><app-icon name="open" />Apri strumento esterno</button> }
    @else if (status().pending === 'merge') { <button type="button" class="button small" (click)="message.emit()"><app-icon name="edit" />Vai al messaggio</button> }
  `,
  styles: `
    :host { display: flex; flex: none; align-items: center; gap: 11px; padding: 9px 14px; border-bottom: 1px solid color-mix(in srgb, var(--mod) 30%, transparent); background: var(--mod-bg); font-size: 12px; }
    :host > app-icon { align-self: flex-start; margin-top: 2px; color: var(--mod); }
    .title { color: var(--mod); font-weight: 640; }
    .title::first-letter { text-transform: uppercase; }
    div { min-width: 0; overflow-wrap: anywhere; }
    code { font: 11.5px var(--mono); }
  `,
  host: { role: 'status' },
})
export class PendingBanner {
  readonly view = input.required<RepoView>();
  readonly status = input.required<RepoStatus>();
  readonly message = output<void>();
  private readonly ops = inject(Ops);
  protected readonly conflicts = computed(() => this.view().changes().conflicts.length);
  protected readonly opened = computed(() => this.ops.current(this.view().ws, this.view().repo)?.kind === 'mergetool');
  protected readonly title = computed(() => `${this.status().pending} in sospeso`);
  protected readonly command = computed(() => { const { pending } = this.status(); return pending === 'merge' ? null : pending; });
  protected readonly text = computed(() => {
    const count = this.conflicts();
    const merge = this.status().pending === 'merge';
    if (count) return `${count} file in conflitto: per ora ${count === 1 ? 'si risolve' : 'si risolvono'} in uno strumento esterno.${merge ? ' Poi il merge si conclude qui, con un commit.' : ''}`;
    return merge ? 'Non ci sono conflitti da risolvere: il merge si conclude con un commit.' : 'Non ci sono conflitti da risolvere.';
  });
  protected tool(): void { this.ops.start(this.view().ws, this.view().repo, { op: 'mergetool' }, 'top'); }
}
