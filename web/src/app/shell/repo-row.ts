import { Component, computed, input, output } from '@angular/core';
import type { RepoInfo, RepoStatus } from '../../../../shared/api';
import { branchText, marksOf } from '../core/repos';
import { Marks } from './marks';

/** Riga della barra laterale. Si ridisegna solo quando cambiano i suoi dati: lo stato invariato resta lo stesso oggetto. */
@Component({
  selector: 'li[appRepoRow]',
  imports: [Marks],
  template: `
    <button type="button" class="open" [title]="repo().path" [attr.aria-label]="label()" [attr.aria-current]="current() ? 'true' : null"
      [tabindex]="reachable() ? 0 : -1" (click)="open.emit()">
      <span class="line"><span class="what"><span class="name">{{ name() }}</span> @if (place(); as where) { <span class="place">{{ where }}</span> }</span> <app-marks [marks]="marks()" /></span>
      <span class="branch">{{ detail() }}</span>
    </button>
    @if (repo().main === null) {
      <button type="button" class="icon star" [class.on]="repo().favorite" [tabindex]="reachable() ? 0 : -1" [attr.aria-pressed]="repo().favorite"
        [attr.aria-label]="repo().favorite ? 'Togli ' + repo().name + ' dai preferiti' : 'Aggiungi ' + repo().name + ' ai preferiti'"
        (click)="star.emit()">{{ repo().favorite ? '★' : '☆' }}</button>
    }
  `,
  styles: `
    :host { position: relative; display: flex; align-items: center; }
    .open { flex: 1; min-width: 0; height: 44px; padding: 4px 14px 4px 32px; border: 0; background: none; text-align: left; }
    .open:hover { background: color-mix(in srgb, var(--select) 55%, transparent); }
    .open[aria-current] { background: var(--select); }
    :host(.linked) .open { padding-left: 46px; }
    .line { display: flex; gap: 8px; align-items: baseline; }
    .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .name { font-weight: 550; }
    :host(.linked) .name { font-weight: 450; }
    .place, .branch { font-size: 12px; color: var(--muted); }
    .place { margin-left: 6px; }
    .branch { display: block; min-height: 17px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .star { position: absolute; left: 5px; width: 24px; height: 24px; font-size: 14px; }
    .star.on { color: var(--warn); }
    .star:not(.on) { opacity: 0; }
    :host(:hover) .star, .star:focus-visible { opacity: 1; }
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
  protected readonly detail = computed(() => {
    const [repo, status] = [this.repo(), this.status()];
    if (repo.main !== null) return `worktree${this.of() ? ` di ${this.of()}` : ''} · ${repo.name}`;
    const branch = branchText(status);
    if (branch === null) return '…';
    return status!.error === undefined && status!.branch !== null && status!.upstream === null ? `${branch} · solo locale` : branch;
  });
  protected readonly label = computed(() => [`${this.name()}${this.place() ? ` in ${this.place()}` : ''}`, this.detail(), ...this.marks().map((m) => m.title)].join(', '));
}
