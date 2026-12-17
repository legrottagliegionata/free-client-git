import { Component, computed, input, output } from '@angular/core';
import type { RepoInfo, RepoStatus } from '../../../../shared/api';
import { branchText, marksOf, shortBranch } from '../core/repos';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { Marks } from './marks';

/** Quanti caratteri di un branch entrano, senza contatori, nella seconda riga e nella prima, che è in corpo più grande e rientrata. */
const ROOM = 33;
const ROOM_LINKED = 29;

/** Riga della barra laterale. Si ridisegna solo quando cambiano i suoi dati: lo stato invariato resta lo stesso oggetto. */
@Component({
  selector: 'li[appRepoRow]',
  imports: [Hint, Icon, Marks],
  template: `
    <button type="button" class="open" [appHint]="hint()" hintSide="right" [attr.aria-label]="label()" [attr.aria-description]="repo().path" [attr.aria-current]="current() ? 'true' : null"
      [tabindex]="reachable() ? 0 : -1" (click)="open.emit()">
      <app-icon [name]="repo().main === null ? 'repo' : 'worktree'" />
      <span class="what"><span class="name">{{ name() }}</span> @if (where(); as where) { <span class="place">{{ where }}</span> }</span>
      <app-marks [marks]="marks()" [max]="3" />
      <span class="branch">@if (detail(); as text) { {{ text }} } @else { <span class="bone"></span> }</span>
    </button>
    @if (repo().main === null) {
      <button type="button" class="button bare small star" [class.on]="repo().favorite" [tabindex]="reachable() ? 0 : -1" [attr.aria-pressed]="repo().favorite"
        [appHint]="starText()" [attr.aria-label]="starText()" (click)="star.emit()"><app-icon name="star" [class.full]="repo().favorite" /></button>
    }
  `,
  styles: `
    :host { position: relative; display: block; margin: 0 6px; }
    :host(.linked) { margin-left: 26px; }
    .open { display: grid; grid-template-columns: 20px 1fr auto; column-gap: 8px; align-items: center; width: 100%; height: 40px; padding: 4px 8px; border: 0; border-radius: 7px; background: none; text-align: left; }
    .open:hover, :host(:hover) .open { background: var(--hover); }
    .open[aria-current], :host(:hover) .open[aria-current] { background: var(--accent-bg); }
    .open:focus-visible { outline-offset: -2px; }
    .open > app-icon { grid-area: 1 / 1 / 3 / 2; color: var(--faint); }
    .open[aria-current] > app-icon { color: var(--accent); }
    .what { grid-area: 1 / 2; min-width: 0; overflow: hidden; line-height: 17px; text-overflow: ellipsis; white-space: nowrap; }
    app-marks { grid-area: 1 / 3 / 3 / 4; }
    .branch { grid-area: 2 / 2; min-width: 0; overflow: hidden; color: var(--muted); font-size: 11.5px; line-height: 15px; text-overflow: ellipsis; white-space: nowrap; }
    .name { font-weight: 600; }
    .place { margin-left: .3em; color: var(--faint); font-weight: 400; }
    :host(.linked) .open { grid-template-columns: 16px 1fr auto; }
    :host(.linked) .name { font-weight: 500; }
    /* Nei risultati di una ricerca, senza il suo repository sopra. */
    :host(.linked.alone) { margin-left: 6px; }
    :host(.linked.alone) .open { grid-template-columns: 20px 1fr auto; }
    :host(.linked.alone) .name { font-weight: 600; }
    /* La stella prende il posto dell'icona, così non copre i contatori. */
    .star { position: absolute; top: 8px; left: 4px; color: var(--faint); opacity: 0; }
    .star.on { color: var(--mod); }
    :host(:hover) .star, :host(:has(:focus-visible)) .star { opacity: 1; }
    :host(:not(.linked):hover) .open > app-icon, :host(:not(.linked):has(:focus-visible)) .open > app-icon { visibility: hidden; }
  `,
  host: { '[class.alone]': 'of() !== undefined' },
})
export class RepoRow {
  readonly repo = input.required<RepoInfo>();
  readonly status = input<RepoStatus>();
  readonly place = input<string>();
  /** Nome del repository principale, quando la riga di un worktree compare senza di lui. */
  readonly of = input<string>();
  readonly current = input(false);
  readonly reachable = input(false);
  readonly open = output();
  readonly star = output();

  protected readonly marks = computed(() => marksOf(this.repo(), this.status()));
  /** Il branch come si vede. Con i contatori accanto non ci sta quasi mai: si decide così, non misurando, e la riga non cambia sotto gli occhi. */
  private shown(branch: string, room: number): string { return this.marks().length || branch.length > room ? shortBranch(branch) : branch; }

  private readonly branch = computed(() => (this.status()?.error === undefined ? this.status()?.branch ?? null : null));
  private readonly local = computed(() => (this.branch() !== null && this.status()!.upstream === null ? ' · solo locale' : ''));
  private readonly worktree = computed(() => this.repo().main !== null);

  protected readonly name = computed(() => {
    const branch = this.branch();
    return this.worktree() ? this.of() ?? (branch === null ? this.repo().name : this.shown(branch, ROOM_LINKED)) : this.repo().name;
  });
  protected readonly where = computed(() => (this.of() === undefined ? this.place() : this.repo().name));
  /** null finché lo stato non è arrivato. */
  protected readonly detail = computed(() => {
    if (this.worktree() && this.of() === undefined) return `worktree · ${this.repo().name}`;
    const branch = this.branch();
    return branch === null ? branchText(this.status()) : `${this.shown(branch, ROOM - this.local().length)}${this.local()}`;
  });

  // Nel nome accessibile e nel suggerimento il branch è sempre intero.
  private readonly title = computed(() => {
    const { name } = this.repo();
    if (this.worktree()) return this.of() === undefined ? this.branch() ?? name : `${this.of()}, worktree ${name}`;
    return this.place() ? `${name} in ${this.place()}` : name;
  });
  private readonly whole = computed(() => (this.branch() === null || (this.worktree() && this.of() === undefined) ? this.detail() : `${this.branch()}${this.local()}`));
  // Di un repository che non si legge il motivo è già il dettaglio.
  private readonly facts = computed(() => [...new Set([this.title(), this.whole(), ...this.marks().map((m) => m.title)])].filter((text) => text !== null));
  protected readonly label = computed(() => this.facts().join(', '));
  protected readonly hint = computed(() => [...this.facts(), this.repo().path].join('\n'));
  protected readonly starText = computed(() => (this.repo().favorite ? `Togli ${this.repo().name} dai preferiti` : `Aggiungi ${this.repo().name} ai preferiti`));
}
