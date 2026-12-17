import { Component, computed, inject } from '@angular/core';
import { branchText, marksOf, placesOf } from '../core/repos';
import { Store } from '../core/store';
import { Badge } from '../ui/badge';
import { Empty } from '../ui/empty';
import { Icon } from '../ui/icon';
import { Marks } from './marks';

/** Contenuto della tab di un repository finché non ci sono grafo e modifiche: dice dove ci si trova e che cosa si sa già. */
@Component({
  selector: 'app-tab-intro',
  imports: [Badge, Empty, Icon, Marks],
  template: `
    @if (repo(); as open) {
      <header class="bar">
        <h1>{{ open.name }} @if (open.place) { <span class="place">{{ open.place }}</span> }</h1>
        @if (open.branch) { <span class="ref"><app-icon class="small" name="branch" /><span>{{ open.branch }}</span></span> } @else if (open.other) { <span class="muted">{{ open.other }}</span> }
        @if (open.upstream) { <span class="upstream"><app-icon name="cloud" /><span>{{ open.upstream }}</span></span> } @else if (open.branch) { <app-badge>solo locale</app-badge> }
        <span class="grow"></span>
        <app-marks [marks]="open.marks" [attr.aria-label]="open.facts" role="img" />
      </header>
      <app-empty icon="branch" heading="Grafo e modifiche arriveranno qui">
        <p>Per ora di questo repository si vedono il branch, i commit da inviare e da ricevere, le modifiche e gli stash.</p>
      </app-empty>
    } @else {
      <app-empty icon="wait" heading="Lettura dei repository"><p>Con molti repository ci vuole qualche secondo.</p></app-empty>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 100%; background: var(--panel); }
    .bar { display: flex; flex: none; align-items: center; gap: 10px; min-width: 0; min-height: 51px; padding: 9px 14px; border-bottom: 1px solid var(--line); background: var(--panel); }
    h1 { flex: none; max-width: 45%; overflow: hidden; font-size: 15px; text-overflow: ellipsis; white-space: nowrap; }
    .place { color: var(--muted); font-weight: 400; }
    .ref { flex: 0 1 auto; }
    .upstream { display: flex; flex: 0 2 auto; align-items: center; gap: 6px; min-width: 0; color: var(--muted); font-size: 12px; }
    .upstream > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    app-empty { flex: 1; }
    app-empty p { max-width: 400px; }
  `,
})
export class TabIntro {
  protected readonly store = inject(Store);
  protected readonly repo = computed(() => {
    const repos = this.store.repos();
    const repo = repos.find((r) => r.id === this.store.activeTab());
    if (!repo) return null;
    const status = this.store.status().get(repo.id);
    const marks = marksOf(repo, status);
    const main = repo.main === null ? undefined : repos.find((r) => r.id === repo.main);
    const branch = status?.error === undefined ? status?.branch ?? null : null;
    return {
      name: main?.name ?? repo.name, place: main ? repo.name : placesOf(repos).get(repo.id) ?? '', branch, other: branch === null ? branchText(status) ?? 'Lettura dello stato…' : null,
      upstream: status?.error === undefined ? status?.upstream ?? null : null, marks, facts: marks.map((m) => m.title).join(', ') || null,
    };
  });
}
