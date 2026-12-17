import { Component, computed, ElementRef, inject, input, output, signal, viewChild } from '@angular/core';
import type { BranchInfo, RepoId, RepoInfo } from '../../../../shared/api';
import { integrationName, shortRef, stateOfRepo, stateText } from '../core/branch-state';
import { ago, Clock } from '../core/clock';
import { branchText, fitBranch, titlesOf } from '../core/repos';
import { Store } from '../core/store';
import { moveFocus, VERTICAL } from '../shell/tab-keys';
import { Badge } from '../ui/badge';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { StateBadge } from './state-badge';

/** Quanti caratteri di un branch entrano nella sua colonna, e sotto il nome quando la colonna non c'è. */
const ROOM = 28;
const ROOM_UNDER = 22;

/** Una riga per cartella di lavoro: i repository e, rientrati, i loro worktree. */
@Component({
  selector: 'app-repo-table',
  imports: [Badge, Hint, Icon, StateBadge],
  template: `
    <table class="card">
      <thead>
        <tr>
          <th class="box"><label><input type="checkbox" [checked]="all()" [indeterminate]="some()" aria-label="Seleziona tutti i repository mostrati" (change)="toggleAll()"></label></th>
          <th class="repo" scope="col">Repository</th><th class="branch" scope="col">Branch</th><th class="state" scope="col">Stato</th><th class="files" scope="col">Modifiche</th>
          <th class="missing" scope="col">Da integrare</th><th class="stash" scope="col">Stash</th><th class="fetched" scope="col">Ultimo fetch</th><th class="go"><span class="unseen">Apri</span></th>
        </tr>
      </thead>
      <tbody #body (keydown)="key($event)" (focusin)="focused($event)">
        @for (row of rows(); track row.repo.id) {
          <tr [attr.data-repo]="row.repo.id" [class.linked]="row.title.worktree" [class.selected]="selected().has(row.repo.id)">
            <td class="box"><label><input type="checkbox" [checked]="selected().has(row.repo.id)" [tabindex]="reachable() === row.repo.id ? 0 : -1" [attr.aria-label]="'Seleziona ' + row.full" (change)="toggle(row.repo.id)"></label></td>
            <th class="repo" scope="row">
              <span class="line"><app-icon [name]="row.title.worktree ? 'worktree' : 'repo'" /><span class="what"><span class="name">{{ row.name }}</span> @if (row.place) { <span class="place">{{ row.place }}</span> }</span></span>
              <span class="under mono">{{ row.under }}</span>
              <button type="button" class="open" [tabindex]="reachable() === row.repo.id ? 0 : -1" [attr.aria-label]="row.label" [appHint]="row.hint" (click)="store.openRepo(row.repo.id)"></button>
            </th>
            @if (row.error !== undefined) { <td class="failed" colspan="7"><app-icon name="warn" />{{ row.error }}</td> } @else {
              <td class="branch mono">@if (row.column === null) { <span class="bone"></span> } @else { {{ row.column }} }</td>
              <td class="state"><div>
                @if (row.pending) { <app-badge tone="bad" icon="warn">{{ row.pending }}</app-badge> }
                @if (row.state; as state) { @if (state.kind === 'aligned') { <span class="muted">{{ state.text }}</span> } @else { <app-state-badge [state]="state" /> } }
                @if (row.others) { <span class="muted">+{{ row.others }} {{ row.others === 1 ? 'altro branch' : 'altri branch' }}<span class="unseen"> con commit da inviare</span></span> }
              </div></td>
              <td class="files">@if (row.files) { <app-badge tone="mod" icon="edit">{{ row.files }}<span class="unseen"> {{ row.files === 1 ? 'file modificato' : 'file modificati' }}</span></app-badge> }</td>
              <td class="missing muted">@if (row.waiting) { <span class="bone"></span> } @else { {{ row.missing }} }</td>
              <td class="stash">@if (row.stash) { <app-badge tone="stash" icon="stash">{{ row.stash }}<span class="unseen"> stash</span></app-badge> }</td>
              <td class="fetched muted">{{ row.fetched }}</td>
              <td class="go"><app-icon name="right" /></td>
            }
          </tr>
        }
      </tbody>
    </table>
  `,
  styles: `
    :host { display: block; }
    /* clip e non hidden: l'intestazione deve poter restare in vista mentre si scorre. */
    table { width: 100%; overflow: clip; border-spacing: 0; table-layout: fixed; }
    th, td { height: 36px; padding: 0 6px; overflow: hidden; border-top: 1px solid var(--line2); font-weight: 400; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
    thead th { position: sticky; z-index: 2; top: -1px; height: 32px; border-top: 0; background: var(--panel2); color: var(--faint); font-size: 11.5px; font-weight: 620; }
    tbody tr { position: relative; }
    tbody tr:hover { background: var(--hover); }
    tbody tr.selected { background: color-mix(in srgb, var(--accent-bg) 60%, var(--panel)); }
    .box { width: 42px; padding: 0; text-overflow: clip; }
    /* Tutta la cella seleziona, e sta sopra al pulsante che copre la riga. */
    .box label { position: relative; z-index: 1; display: grid; place-items: center; width: 42px; height: 36px; cursor: pointer; }
    .repo { width: 228px; }
    .state { width: 240px; }
    .files { width: 78px; }
    .missing { width: 128px; }
    .stash { width: 60px; }
    .fetched { width: 104px; }
    .go { width: 34px; color: var(--faint); }
    .go app-icon { display: grid; }
    .missing .bone { width: 70%; }
    .line { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .line app-icon { color: var(--faint); }
    .linked .line { padding-left: 22px; }
    .linked .name { font-weight: 500; }
    .what { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .name { font-weight: 600; }
    .place { margin-left: .35em; color: var(--faint); }
    td.mono { color: var(--muted); }
    .state > div { display: flex; align-items: center; gap: 6px; }
    .under { display: none; }
    .open { position: absolute; inset: 0; border: 0; background: none; }
    .failed { color: var(--bad); }
    .failed app-icon { margin-right: 6px; vertical-align: -3px; }
    @container overview (width < 1060px) {
      .branch, .go { display: none; }
      .repo { width: auto; }
      td, tbody th { height: 48px; }
      .box label { height: 48px; }
      thead .box label { height: 32px; }
      .under { display: block; overflow: hidden; padding-left: 25px; color: var(--muted); font-size: 11.5px; text-overflow: ellipsis; }
      .linked .under { padding-left: 47px; }
      .state { width: 158px; }
      .state > div { flex-wrap: wrap; gap: 2px 6px; font-size: 12px; }
      .files { width: 72px; }
      .missing { width: 122px; }
      .stash { width: 52px; }
      .fetched { width: 98px; }
    }
  `,
})
export class RepoTable {
  readonly repos = input.required<readonly RepoInfo[]>();
  readonly selected = input.required<ReadonlySet<RepoId>>();
  /** Branch dei ticket; null finché non sono arrivati. */
  readonly branches = input.required<ReadonlyMap<string, BranchInfo> | null>();
  readonly selectedChange = output<ReadonlySet<RepoId>>();
  protected readonly store = inject(Store);
  private readonly clock = inject(Clock);
  private readonly body = viewChild.required<ElementRef<HTMLElement>>('body');
  private readonly lastFocused = signal<RepoId | null>(null);

  private readonly titles = computed(() => titlesOf(this.store.repos()));
  protected readonly rows = computed(() => { const shown = new Set(this.repos().map((r) => r.id)); return this.repos().map((repo) => {
    const status = this.store.status().get(repo.id);
    const title = this.titles().get(repo.id) ?? { name: repo.name, place: '', worktree: false };
    const full = `${title.name}${title.place ? ` in ${title.place}` : ''}`;
    const info = status?.branch ? this.branches()?.get(`${repo.main ?? repo.id}:refs/heads/${status.branch}`) : undefined;
    const into = status?.integration ?? null;
    // Sul branch di integrazione non c'è nulla da integrare; senza, non si sa.
    const counted = status !== undefined && into !== null && status.branch !== null && status.branch !== shortRef(into);
    const state = status ? stateOfRepo(status, info) : null;
    const missing = !info || info.missing === null || info.state === 'new' ? '' : info.missing === 0 ? `tutto in ${integrationName(into)}` : `${info.missing} non in ${integrationName(into)}`;
    const fetched = !status?.hasRemote ? '' : status.lastFetch === null ? 'mai' : ago(status.lastFetch, this.clock.now());
    const branch = branchText(status);
    const fit = (room: number) => (status?.error === undefined && status?.branch ? fitBranch(status.branch, room) : branch);
    return {
      // Sotto il suo repository basta il nome della cartella; da solo il worktree deve dire di chi è.
      repo, title, full, name: repo.name, place: repo.main === null ? title.place : shown.has(repo.main) ? '' : `di ${title.name}`, error: status?.error, state,
      column: fit(ROOM), under: fit(ROOM_UNDER), label: [`Apri ${full}`, branch].filter(Boolean).join(', '), pending: status?.pending ?? null, files: status?.files.length ?? 0,
      // Stash e altri branch sono del repository intero: il worktree non li ripete.
      others: repo.main === null ? status?.otherAhead ?? 0 : 0, stash: repo.main === null ? status?.stash ?? 0 : 0,
      missing, waiting: counted && this.branches() === null && this.store.ticketsError() === null, fetched,
      hint: [full, branch, repo.main === null && status?.otherAhead ? `${status.otherAhead === 1 ? 'Un altro branch ha' : `Altri ${status.otherAhead} branch hanno`} commit da inviare` : '', state && `${stateText(state)}: ${state.meaning.charAt(0).toLowerCase()}${state.meaning.slice(1)}`, repo.path].filter(Boolean).join('\n'),
    };
  }); });
  private readonly count = computed(() => this.repos().filter((r) => this.selected().has(r.id)).length);
  protected readonly all = computed(() => this.count() > 0 && this.count() === this.repos().length);
  protected readonly some = computed(() => this.count() > 0 && !this.all());
  /** La tabella è una sola fermata del tasto Tab per colonna: la riga usata per ultima, o la prima. */
  protected readonly reachable = computed(() => {
    const last = this.lastFocused();
    return this.repos().some((r) => r.id === last) ? last : this.repos()[0]?.id ?? null;
  });

  protected toggle(id: RepoId): void {
    const next = new Set(this.selected());
    if (!next.delete(id)) next.add(id);
    this.selectedChange.emit(next);
  }

  protected toggleAll(): void {
    const next = new Set(this.selected());
    const add = !this.all();
    for (const { id } of this.repos()) if (add) next.add(id); else next.delete(id);
    this.selectedChange.emit(next);
  }

  protected key(event: KeyboardEvent): void {
    const column = (event.target as HTMLElement).matches('input') ? 'input' : '.open';
    moveFocus(event, [...this.body().nativeElement.querySelectorAll<HTMLElement>(column)], VERTICAL);
  }

  protected focused(event: FocusEvent): void {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-repo]');
    if (row) this.lastFocused.set(row.dataset['repo']!);
  }
}
