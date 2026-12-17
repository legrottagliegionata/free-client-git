import { Component, computed, input, output } from '@angular/core';
import type { RepoInfo, RepoStatus } from '../../../../shared/api';
import { branchText, marksOf } from '../core/repos';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { Marks } from './marks';

/** Riga della barra laterale. Si ridisegna solo quando cambiano i suoi dati: lo stato invariato resta lo stesso oggetto. */
@Component({
  selector: 'li[appRepoRow]',
  imports: [Hint, Icon, Marks],
  template: `
    <button type="button" class="open" [appHint]="hint()" hintSide="right" [attr.aria-label]="label()" [attr.aria-description]="repo().path" [attr.aria-current]="current() ? 'true' : null"
      [tabindex]="reachable() ? 0 : -1" (click)="open.emit()">
      <app-icon [name]="repo().main === null ? 'repo' : 'worktree'" />
      <span class="what"><span class="name">{{ name() }}</span> @if (place(); as where) { <span class="place">{{ where }}</span> }</span>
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
    /* La stella prende il posto dell'icona, così non copre i contatori. */
    .star { position: absolute; top: 8px; left: 4px; color: var(--faint); opacity: 0; }
    .star.on { color: var(--mod); }
    :host(:hover) .star, :host(:has(:focus-visible)) .star { opacity: 1; }
    :host(:not(.linked):hover) .open > app-icon, :host(:not(.linked):has(:focus-visible)) .open > app-icon { visibility: hidden; }
  `,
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
  protected readonly name = computed(() => (this.repo().main !== null && this.status()?.branch) || this.repo().name);
  /** null finché lo stato non è arrivato. */
  protected readonly detail = computed(() => {
    const [repo, status] = [this.repo(), this.status()];
    if (repo.main !== null) return `worktree${this.of() ? ` di ${this.of()}` : ''} · ${repo.name}`;
    const branch = branchText(status);
    if (branch === null) return null;
    return status!.error === undefined && status!.branch !== null && status!.upstream === null ? `${branch} · solo locale` : branch;
  });
  private readonly title = computed(() => `${this.name()}${this.place() ? ` in ${this.place()}` : ''}`);
  // Di un repository che non si legge il motivo è già il dettaglio.
  private readonly facts = computed(() => [...new Set([this.title(), this.detail(), ...this.marks().map((m) => m.title)])].filter((text) => text !== null));
  protected readonly label = computed(() => this.facts().join(', '));
  protected readonly hint = computed(() => [...this.facts(), this.repo().path].join('\n'));
  protected readonly starText = computed(() => (this.repo().favorite ? `Togli ${this.repo().name} dai preferiti` : `Aggiungi ${this.repo().name} ai preferiti`));
}
