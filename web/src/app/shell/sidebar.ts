import { afterNextRender, Component, computed, ElementRef, inject, Injector, signal, viewChild } from '@angular/core';
import type { RepoId, RepoInfo } from '../../../../shared/api';
import { FILTERS, matchesFilter, placesOf, type RepoFilter } from '../core/repos';
import { Store } from '../core/store';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { RepoRow } from './repo-row';
import { moveFocus, VERTICAL } from './tab-keys';

const ICONS: Record<RepoFilter, IconName> = { push: 'up', dirty: 'edit', stash: 'stash', pending: 'warn' };
const HINTS: Record<RepoFilter, string> = {
  push: 'Solo i repository con commit da inviare', dirty: 'Solo i repository con modifiche', stash: 'Solo i repository con stash',
  pending: 'Solo i repository con un merge, un rebase o altro in sospeso',
};

interface Row { repo: RepoInfo; of: string | undefined }

@Component({
  selector: 'app-sidebar',
  imports: [Empty, Hint, Icon, RepoRow],
  template: `
    <nav id="repositories" aria-label="Repository">
      <div class="filters" role="group" aria-label="Filtri">
        @for (filter of filters; track filter.key) {
          <button type="button" [attr.aria-pressed]="store.filter() === filter.key" [appHint]="hints[filter.key]" (click)="toggle(filter.key)">
            <app-icon class="small" [name]="icons[filter.key]" /><span class="unseen">{{ filter.label }}</span> <b>{{ store.loaded() ? totals()?.[filter.key] : '–' }}</b>
          </button>
        }
      </div>
      <div class="result" [class.unseen]="!narrowed()">
        <p role="status">{{ summary() }}</p>
        @if (narrowed()) { <button type="button" class="button quiet" (click)="reset()">Mostra tutti</button> }
      </div>
      <div class="list" #list (keydown)="listKey($event)" (focusin)="focused($event)">
        @for (section of sections(); track section.name) {
          <h2 [id]="'section-' + section.name">{{ section.title }} @if (section.total) { <span class="total">{{ section.total }}</span> }</h2>
          <ul [attr.aria-labelledby]="'section-' + section.name">
            @for (row of section.rows; track row.repo.id) {
              <li appRepoRow [attr.data-repo]="row.repo.id" [class.linked]="row.repo.main !== null"
                [repo]="row.repo" [status]="store.status().get(row.repo.id)" [place]="places().get(row.repo.id)" [of]="row.of"
                [current]="store.activeTab() === row.repo.id" [reachable]="reachable() === row.repo.id"
                (open)="store.openRepo(row.repo.id)" (star)="star(row.repo)"></li>
            }
          </ul>
        } @empty {
          @if (!store.loaded()) {
            <div class="waiting" aria-hidden="true">@for (width of waiting; track $index) { <div><span class="bone"></span><span class="bone" [style.width.%]="width"></span></div> }</div>
          } @else if (store.repos().length) {
            <app-empty class="compact" icon="search" heading="Nessun repository corrisponde"><p>Cambia la ricerca o togli il filtro.</p></app-empty>
          } @else {
            <app-empty class="compact" icon="folder" heading="Nessun repository"><p>Le cartelle di questo workspace non ne contengono. Controllale nelle impostazioni.</p></app-empty>
          }
        }
      </div>
    </nav>
  `,
  styles: `
    :host { flex: none; width: 272px; border-right: 1px solid var(--line); background: var(--panel2); }
    nav { display: flex; flex-direction: column; height: 100%; }
    .filters { display: flex; flex: none; gap: 5px; padding: 10px 10px 6px; }
    .filters button { display: flex; flex: 1; align-items: center; justify-content: center; gap: 5px; height: 28px; padding: 0; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
    .filters b { font-weight: 600; }
    .filters button:hover { border-color: var(--accent-line); background: var(--hover); color: var(--text); }
    .filters button[aria-pressed=true] { border-color: var(--accent-line); background: var(--accent-bg); color: var(--accent); }
    .result:not(.unseen) { display: flex; flex: none; align-items: center; justify-content: space-between; padding: 0 6px 2px 14px; color: var(--muted); font-size: 12px; }
    .list { flex: 1; min-height: 0; overflow-y: auto; padding-bottom: 10px; }
    h2 { display: flex; align-items: center; padding: 10px 14px 4px; color: var(--faint); font-size: 11px; font-weight: 650; }
    .total { margin-left: auto; font-weight: 500; font-variant-numeric: tabular-nums; }
    .waiting { display: grid; gap: 15px; padding: 14px 14px 0 42px; }
    .waiting div { display: grid; gap: 7px; }
    .waiting .bone:last-child { height: 7px; }
  `,
})
export class Sidebar {
  protected readonly store = inject(Store);
  private readonly injector = inject(Injector);
  protected readonly filters = FILTERS;
  protected readonly icons = ICONS;
  protected readonly hints = HINTS;
  protected readonly waiting = [35, 70, 45, 35, 80, 55, 35, 65, 40, 75];
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  private readonly lastFocused = signal<RepoId | null>(null);

  protected readonly places = computed(() => placesOf(this.store.repos()));
  protected readonly totals = computed(() => this.store.totals().get(this.store.active()?.id ?? ''));
  protected readonly narrowed = computed(() => this.store.loaded() && (this.store.query().trim() !== '' || this.store.filter() !== null));

  /** Preferiti in cima, poi gli altri nell'ordine del workspace; i worktree seguono il loro repository. */
  protected readonly sections = computed(() => {
    const repos = this.store.repos();
    const units = repos.filter((r) => r.main === null);
    const linked = Map.groupBy(repos.filter((r) => r.main !== null), (r) => r.main!);
    const rows = (some: RepoInfo[]): Row[] => some.flatMap((unit) => {
      const visible = this.matches(unit);
      const below = (linked.get(unit.id) ?? []).filter((r) => this.matches(r));
      return [...(visible ? [{ repo: unit, of: undefined }] : []), ...below.map((repo) => ({ repo, of: visible ? undefined : unit.name }))];
    });
    return [
      { name: 'favorites', title: 'Preferiti', total: 0, rows: rows(units.filter((r) => r.favorite)) },
      { name: 'all', title: 'Repository', total: this.narrowed() ? 0 : units.length, rows: rows(units.filter((r) => !r.favorite)) },
    ].filter((section) => section.rows.length);
  });
  private readonly rows = computed(() => this.sections().flatMap((section) => section.rows));
  /** L'elenco è una sola fermata del tasto Tab: la riga usata per ultima, quella aperta o la prima. */
  protected readonly reachable = computed(() => {
    const ids = this.rows().map((r) => r.repo.id);
    return [this.lastFocused(), this.store.activeTab()].find((id) => id !== null && ids.includes(id)) ?? ids[0] ?? null;
  });
  protected readonly summary = computed(() => (
    !this.store.loaded() ? 'Lettura dei repository…' : this.narrowed() ? `${this.rows().length} di ${this.store.repos().length} mostrati` : ''
  ));

  focusFirst(): void { this.buttons()[0]?.focus(); }
  openFirst(): void {
    const first = this.rows()[0];
    if (first) this.store.openRepo(first.repo.id);
  }

  private matches(repo: RepoInfo): boolean {
    const status = this.store.status().get(repo.id);
    const filter = this.store.filter();
    if (filter && !matchesFilter(filter, repo, status)) return false;
    const text = `${repo.folder} ${repo.name} ${status?.branch ?? ''}`.toLowerCase();
    return this.store.query().toLowerCase().split(/\s+/).every((word) => text.includes(word));
  }

  protected toggle(filter: RepoFilter): void {
    this.store.setFilter(this.store.filter() === filter ? null : filter);
  }

  protected star(repo: RepoInfo): void {
    void this.store.toggleFavorite(repo);
    // La riga cambia sezione e viene ricreata: il fuoco deve restare sulla sua stella.
    this.later(() => this.list().nativeElement.querySelector<HTMLElement>(`[data-repo="${CSS.escape(repo.id)}"] .star`)?.focus({ preventScroll: true }));
  }

  protected reset(): void {
    this.store.setFilter(null);
    this.store.setQuery('');
    // Il pulsante appena premuto sparisce.
    this.later(() => this.focusFirst());
  }

  private later(write: () => void): void { afterNextRender({ write }, { injector: this.injector }); }

  protected listKey(event: KeyboardEvent): void {
    if (!(event.target as HTMLElement).matches('button.open')) return;
    moveFocus(event, this.buttons(), VERTICAL);
  }

  protected focused(event: FocusEvent): void {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-repo]');
    this.lastFocused.set(row?.dataset['repo'] ?? null);
  }

  private buttons(): HTMLElement[] {
    return [...this.list().nativeElement.querySelectorAll<HTMLElement>('button.open')];
  }
}
