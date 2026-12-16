import { Component, computed, ElementRef, inject, signal, viewChild } from '@angular/core';
import type { RepoId, RepoInfo } from '../../../../shared/api';
import { FILTERS, matchesFilter, placesOf, plural, type RepoFilter } from '../core/repos';
import { Store } from '../core/store';
import { RepoRow } from './repo-row';
import { moveFocus, VERTICAL } from './tab-keys';

@Component({
  selector: 'app-sidebar',
  imports: [RepoRow],
  template: `
    <nav id="repositories" aria-label="Repository">
      <input type="search" class="field" placeholder="Cerca…" aria-label="Cerca un repository per nome, cartella o branch" autocomplete="off" spellcheck="false"
        #search [value]="store.query()" (input)="store.setQuery(search.value)" (keydown)="searchKey($event)">
      <div class="filters" role="group" aria-label="Filtri">
        @for (filter of filters; track filter.key) {
          <button type="button" [attr.aria-pressed]="store.filter() === filter.key" (click)="toggle(filter.key)"><span>{{ filter.label }}</span> <b>{{ totals()?.[filter.key] ?? 0 }}</b></button>
        }
      </div>
      <ul #list (keydown)="listKey($event)" (focusin)="focused($event)">
        @for (row of rows(); track row.repo.id) {
          <li appRepoRow [attr.data-repo]="row.repo.id" [class.linked]="row.repo.main !== null"
            [repo]="row.repo" [status]="store.status().get(row.repo.id)" [place]="places().get(row.repo.id)" [of]="row.of"
            [current]="store.activeTab() === row.repo.id" [reachable]="reachable() === row.repo.id"
            (open)="store.openRepo(row.repo.id)" (star)="store.toggleFavorite(row.repo)"></li>
        } @empty {
          <li class="empty">
            @if (!store.loaded()) { Lettura dei repository… }
            @else if (store.repos().length) {
              <p>Nessun repository corrisponde.</p> <button type="button" class="button" (click)="reset()">Mostra tutti</button>
            }
            @else { Nessun repository nelle cartelle di questo workspace. Controllale nelle impostazioni. }
          </li>
        }
      </ul>
      <p class="summary" role="status">{{ summary() }}</p>
    </nav>
  `,
  styles: `
    :host { flex: none; width: 310px; border-right: 1px solid var(--line); background: var(--side); }
    nav { display: flex; flex-direction: column; height: 100%; }
    .field { margin: 10px 14px 0; }
    .filters { display: grid; grid-template-columns: repeat(4, auto); gap: 4px; padding: 8px 14px; }
    .filters button { display: flex; flex-direction: column-reverse; align-items: center; min-width: 0; padding: 2px 0 3px; border: 1px solid var(--edge); border-radius: 6px; background: var(--bg); font-size: 11px; line-height: 1.25; white-space: nowrap; }
    .filters b { font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .filters button:hover { background: var(--select); }
    .filters button[aria-pressed=true] { border-color: var(--accent); background: var(--accent); color: var(--bg); }
    ul { flex: 1; overflow-y: auto; padding-bottom: 10px; }
    .empty { padding: 14px; color: var(--muted); }
    .empty .button { margin-top: 8px; }
    .summary { padding: 8px 14px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
    @media (max-width: 1250px) {
      :host { width: 260px; }
      .filters { gap: 3px; padding: 8px 8px; }
      .filters button { font-size: 10.5px; }
    }
  `,
})
export class Sidebar {
  protected readonly store = inject(Store);
  protected readonly filters = FILTERS;
  private readonly search = viewChild.required<ElementRef<HTMLInputElement>>('search');
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');
  private readonly lastFocused = signal<RepoId | null>(null);

  protected readonly places = computed(() => placesOf(this.store.repos()));
  protected readonly totals = computed(() => this.store.totals().get(this.store.active()?.id ?? ''));

  /** Preferiti in cima, poi l'ordine del workspace; i worktree seguono il loro repository. */
  protected readonly rows = computed(() => {
    const repos = this.store.repos();
    const units = repos.filter((r) => r.main === null);
    const linked = Map.groupBy(repos.filter((r) => r.main !== null), (r) => r.main!);
    return [...units.filter((r) => r.favorite), ...units.filter((r) => !r.favorite)].flatMap((unit) => {
      const visible = this.matches(unit);
      const below = (linked.get(unit.id) ?? []).filter((r) => this.matches(r));
      return [...(visible ? [{ repo: unit, of: undefined }] : []), ...below.map((repo) => ({ repo, of: visible ? undefined : unit.name }))];
    });
  });
  /** L'elenco è una sola fermata del tasto Tab: la riga usata per ultima, quella aperta o la prima. */
  protected readonly reachable = computed(() => {
    const ids = this.rows().map((r) => r.repo.id);
    return [this.lastFocused(), this.store.activeTab()].find((id) => id !== null && ids.includes(id)) ?? ids[0] ?? null;
  });
  protected readonly summary = computed(() => {
    const repos = this.store.repos();
    if (!repos.length) return '';
    if (this.store.query().trim() || this.store.filter()) return `${this.rows().length} di ${repos.length} mostrati`;
    const worktrees = repos.filter((r) => r.main !== null).length;
    return [`${repos.length - worktrees} repository`, ...(worktrees ? [plural(worktrees, 'worktree', 'worktree')] : [])].join(', ');
  });

  focusSearch(): void {
    this.search().nativeElement.focus();
    this.search().nativeElement.select();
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

  protected reset(): void {
    this.store.setFilter(null);
    this.store.setQuery('');
    this.focusSearch();
  }

  protected searchKey(event: KeyboardEvent): void {
    if (event.key === 'ArrowDown') { event.preventDefault(); this.buttons()[0]?.focus(); }
    if (event.key === 'Escape') this.store.setQuery('');
    const first = this.rows()[0];
    if (event.key === 'Enter' && first) this.store.openRepo(first.repo.id);
  }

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
