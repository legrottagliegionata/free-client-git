import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { afterNextRender, Component, computed, ElementRef, inject, Injector, input, output, signal, viewChild } from '@angular/core';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { SearchField } from '../ui/search-field';
import { RowWindow, WindowScroller } from '../ui/window';
import { refName } from './labels';
import { rowFor } from './list-keys';

const HEIGHT = 32;
/** Quante righe si vedono insieme al massimo. */
const VISIBLE = 11;
interface Option { ref: string | null; name: string; icon: IconName; note: string }

/** Quali commit mostra il grafo: tutti i branch, quello attivo o un altro, che si cerca scrivendo. */
@Component({
  selector: 'app-scope-menu',
  imports: [CdkConnectedOverlay, CdkOverlayOrigin, Hint, Icon, SearchField, WindowScroller],
  template: `
    <button type="button" class="trigger" cdkOverlayOrigin #origin="cdkOverlayOrigin" #trigger aria-haspopup="dialog" [attr.aria-expanded]="open()" [attr.aria-label]="'Branch mostrati nel grafo: ' + label()" [appHint]="open() ? '' : 'Branch mostrati nel grafo\\n' + label()"
      (click)="toggle()" (keydown.arrowdown)="$event.preventDefault(); show()">
      <app-icon class="small" [name]="value() === null ? 'worktree' : 'branch'" /><span>{{ label() }}</span><app-icon class="small" name="expand" />
    </button>
    <ng-template cdkConnectedOverlay [cdkConnectedOverlayOrigin]="origin" [cdkConnectedOverlayOpen]="open()" [cdkConnectedOverlayPositions]="positions" [cdkConnectedOverlayViewportMargin]="8" [cdkConnectedOverlayPush]="true"
      (overlayOutsideClick)="outside($event)" (detach)="open.set(false)">
      <div class="menu panel" role="dialog" aria-label="Branch da mostrare nel grafo" (keydown)="key($event)">
        <app-search-field label="Cerca un branch" placeholder="Cerca un branch" list="scope-list" [option]="options().length ? 'scope-' + at() : null" [value]="query()" (valueChange)="search($event)" />
        <div class="list" id="scope-list" role="listbox" aria-label="Branch" [appWindow]="rows" [style.height.px]="shownHeight()">
          <div class="sheet" role="presentation" [style.height.px]="rows.total()">
            <div role="presentation" [style.transform]="'translateY(' + rows.start() + 'px)'">
              @for (option of shown(); track option.ref) {
                <div class="option" role="option" [id]="'scope-' + option.index" [class.at]="option.index === at()" [attr.aria-selected]="option.ref === value()" (click)="pick(option.ref)" (mousemove)="at.set(option.index)" [appHint]="option.name" hintSide="right">
                  <app-icon [name]="option.icon" /><span class="name">{{ option.name }}</span>@if (option.note) { <span class="note">{{ option.note }}</span> }@if (option.ref === value()) { <app-icon class="small" name="check" /> }
                </div>
              }
            </div>
          </div>
        </div>
        @if (!options().length) { <p class="none" role="status">Nessun branch con questo nome.</p> }
      </div>
    </ng-template>
  `,
  styles: `
    :host { display: flex; flex: 0 1 auto; min-width: 0; }
    .trigger { display: flex; align-items: center; gap: 5px; min-width: 0; max-width: 220px; height: 22px; padding: 0 6px; border: 1px solid transparent; border-radius: var(--radius-small); background: none; color: var(--muted); font-size: 11.5px; font-weight: 600; white-space: nowrap; }
    .trigger:hover, .trigger[aria-expanded=true] { border-color: var(--line); background: var(--panel); color: var(--text); }
    .trigger:focus-visible { outline-offset: 0; }
    .trigger span { overflow: hidden; text-overflow: ellipsis; }
    .panel { width: 340px; max-width: calc(100vw - 16px); max-height: none; overflow: hidden; }
    app-search-field { margin: 3px 3px 6px; }
    .list { overflow: hidden auto; }
    .option { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 10px 0 9px; border-radius: var(--radius-small); white-space: nowrap; cursor: default; }
    .option > app-icon { color: var(--faint); }
    .option.at { background: var(--accent-bg); }
    .option.at > app-icon { color: var(--accent); }
    .option .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .note { flex: none; color: var(--muted); font-size: 11.5px; }
    .none { padding: 8px 10px 10px; color: var(--muted); font-size: 12px; }
  `,
})
export class ScopeMenu {
  readonly refs = input.required<readonly string[]>();
  readonly branch = input.required<string | null>();
  readonly value = input.required<string | null>();
  readonly valueChange = output<string | null>();
  private readonly injector = inject(Injector);
  private readonly trigger = viewChild.required<ElementRef<HTMLElement>>('trigger');
  private readonly field = viewChild(SearchField);
  private readonly scroller = viewChild(WindowScroller);
  protected readonly open = signal(false);
  protected readonly query = signal('');
  /** Voce su cui agisce Invio. */
  protected readonly at = signal(0);
  protected readonly positions = [
    { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 } as const,
    { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 } as const,
  ];

  protected readonly label = computed(() => { const ref = this.value(); return ref === null ? 'Tutti i branch' : refName(ref); });
  protected readonly options = computed<Option[]>(() => {
    const current = `refs/heads/${this.branch()}`;
    const refs = this.refs();
    const all: Option[] = [
      { ref: null, name: 'Tutti i branch', icon: 'worktree', note: '' },
      ...refs.filter((r) => r === current).map((ref) => ({ ref, name: refName(ref), icon: 'branch' as const, note: 'attivo' })),
      ...refs.filter((r) => r !== current && r.startsWith('refs/heads/')).map((ref) => ({ ref, name: refName(ref), icon: 'branch' as const, note: '' })),
      ...refs.filter((r) => r.startsWith('refs/remotes/')).map((ref) => ({ ref, name: refName(ref), icon: 'cloud' as const, note: 'remoto' })),
    ];
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return all.filter((o) => words.every((w) => o.name.toLowerCase().includes(w)));
  });
  protected readonly rows = new RowWindow(() => this.options().length, (n) => n * HEIGHT);
  protected readonly shown = computed(() => {
    const { first, last } = this.rows.range();
    return this.options().slice(first, last).map((option, n) => ({ ...option, index: first + n }));
  });
  protected readonly shownHeight = computed(() => Math.min(VISIBLE, this.options().length) * HEIGHT);

  protected toggle(): void { if (this.open()) this.close(); else this.show(); }

  protected show(): void {
    this.query.set('');
    this.at.set(Math.max(0, this.options().findIndex((o) => o.ref === this.value())));
    this.rows.top.set(0);
    this.open.set(true);
    afterNextRender({ write: () => { this.field()?.focus(); this.scroller()?.scrollToRow(this.at()); } }, { injector: this.injector });
  }

  private close(): void {
    this.open.set(false);
    this.trigger().nativeElement.focus();
  }

  /** Il clic sul pulsante lo chiude già da solo. */
  protected outside(event: MouseEvent): void { if (!this.trigger().nativeElement.contains(event.target as Node)) this.open.set(false); }

  protected search(text: string): void {
    this.query.set(text);
    this.at.set(0);
    this.scroller()?.scrollTo(0);
  }

  protected pick(ref: string | null): void {
    this.close();
    if (ref !== this.value()) this.valueChange.emit(ref);
  }

  protected key(event: KeyboardEvent): void {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.close(); return; }
    if (event.key === 'Tab') { this.close(); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      const option = this.options()[this.at()];
      if (option) this.pick(option.ref);
      return;
    }
    // Inizio e Fine servono al testo della ricerca.
    const to = /^(Home|End)$/.test(event.key) ? null : rowFor(event, this.at(), this.options().length, this.rows.page());
    if (to === null) return;
    event.preventDefault();
    this.at.set(to);
    this.scroller()?.scrollToRow(to);
  }
}
