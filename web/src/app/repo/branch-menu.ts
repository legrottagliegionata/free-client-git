import { CdkConnectedOverlay, CdkOverlayOrigin } from '@angular/cdk/overlay';
import { afterNextRender, Component, computed, ElementRef, inject, Injector, input, signal, viewChild } from '@angular/core';
import type { RepoStatus } from '../../../../shared/api';
import { isOpenIn, shortRef, type StateLabel, stateOf, stateText } from '../core/branch-state';
import { Ops } from '../core/ops';
import { Store } from '../core/store';
import { StateBadge } from '../overview/state-badge';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { SearchField } from '../ui/search-field';
import { RowWindow, WindowScroller } from '../ui/window';
import { refName } from './labels';
import { rowFor } from './list-keys';
import type { RepoView } from './repo-view';

const HEIGHT = 34;
const VISIBLE = 11;

interface Option {
  ref: string; name: string; icon: IconName; current: boolean; state: StateLabel | null;
  /** Aperto in un altro worktree: la sua tab, se è nel workspace, e dove sta. */
  elsewhere: { repo: string | null; path: string } | null;
  about: string;
}

/** Il branch attivo e, premendolo, gli altri: per passarci, o per andare alla tab in cui sono già aperti. */
@Component({
  selector: 'app-branch-menu',
  imports: [CdkConnectedOverlay, CdkOverlayOrigin, Hint, Icon, SearchField, StateBadge, WindowScroller],
  template: `
    <button type="button" class="button trigger" cdkOverlayOrigin #origin="cdkOverlayOrigin" #trigger aria-haspopup="dialog" [attr.aria-expanded]="open()" [attr.aria-label]="about().replace('\\n', ': ') + '. Cambia branch'" [appHint]="open() ? '' : about()"
      (click)="toggle()" (keydown.arrowdown)="$event.preventDefault(); show()">
      <app-icon [name]="status().branch === null ? 'commit' : 'branch'" [class.detached]="status().branch === null" /><span>{{ name() }}</span><app-icon name="expand" />
    </button>
    <ng-template cdkConnectedOverlay [cdkConnectedOverlayOrigin]="origin" [cdkConnectedOverlayOpen]="open()" [cdkConnectedOverlayPositions]="positions" [cdkConnectedOverlayViewportMargin]="8" [cdkConnectedOverlayPush]="true"
      (overlayOutsideClick)="outside($event)" (detach)="open.set(false)">
      <div class="menu panel" role="dialog" aria-label="Branch del repository" (keydown)="key($event)">
        <app-search-field label="Cerca un branch" placeholder="Cerca un branch" list="branch-list" [option]="options().length ? 'branch-' + at() : null" [value]="query()" (valueChange)="search($event)" />
        @if (locked(); as why) { <p class="why" role="status"><app-icon name="info" /><span>{{ why }}</span></p> }
        <div class="list" id="branch-list" role="listbox" aria-label="Branch" [appWindow]="rows" [style.height.px]="shownHeight()">
          <div class="sheet" role="presentation" [style.height.px]="rows.total()">
            <div role="presentation" [style.transform]="'translateY(' + rows.start() + 'px)'">
              @for (option of shown(); track option.ref) {
                <div class="option" role="option" [id]="'branch-' + option.index" [class.at]="option.index === at()" [class.current]="option.current" [attr.aria-selected]="option.current" [attr.aria-disabled]="stopped(option) || null" (click)="pick(option, $event)" (mousemove)="at.set(option.index)" [appHint]="option.about" hintSide="right">
                  <app-icon [name]="option.icon" /><span class="name">{{ option.name }}</span>
                  @if (option.state; as state) { <app-state-badge [state]="state" /> }
                  @if (option.current) { <span class="note">attivo</span><app-icon class="small" name="check" /> }
                  @else if (option.elsewhere; as there) { <span class="note" [class.go]="there.repo">{{ there.repo ? 'Apri quella tab' : 'in ' + there.path }}</span>@if (there.repo) { <app-icon class="small go" name="open" /> } }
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
    .trigger { flex: 0 1 auto; justify-content: flex-start; gap: 8px; min-width: 0; padding: 0 10px; font-weight: 620; }
    .trigger > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .detached { color: var(--mod); }
    .panel { width: 460px; max-width: calc(100vw - 16px); max-height: none; overflow: hidden; }
    app-search-field { margin: 3px 3px 6px; }
    .why { display: flex; gap: 8px; margin: 0 3px 6px; padding: 7px 9px; border-radius: var(--radius-small); background: var(--mod-bg); color: var(--mod); font-size: 12px; }
    .list { overflow: hidden auto; }
    .option { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px 0 9px; border-radius: var(--radius-small); white-space: nowrap; cursor: default; }
    .option > app-icon { color: var(--faint); }
    .option.at { background: var(--accent-bg); }
    .option.at > app-icon { color: var(--accent); }
    .name { flex: 1 1 auto; min-width: 60px; overflow: hidden; text-overflow: ellipsis; }
    .current .name { font-weight: 620; }
    .note { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--muted); font-size: 11.5px; text-overflow: ellipsis; }
    .option .go { flex: none; color: var(--accent); font-weight: 600; }
    .option[aria-disabled=true]:not(.current) .name { color: var(--faint); }
    .none { padding: 8px 10px 10px; color: var(--muted); font-size: 12px; }
  `,
})
export class BranchMenu {
  readonly view = input.required<RepoView>();
  readonly status = input.required<RepoStatus>();
  /** Perché adesso non si può cambiare branch. */
  readonly locked = input('');
  private readonly store = inject(Store);
  private readonly ops = inject(Ops);
  private readonly injector = inject(Injector);
  private readonly trigger = viewChild.required<ElementRef<HTMLElement>>('trigger');
  private readonly field = viewChild(SearchField);
  private readonly scroller = viewChild(WindowScroller);
  protected readonly open = signal(false);
  protected readonly query = signal('');
  protected readonly at = signal(0);
  protected readonly positions = [{ originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 } as const];

  protected readonly name = computed(() => { const { branch, head } = this.status(); return branch ?? `HEAD staccato su ${head?.slice(0, 8)}`; });
  protected readonly about = computed(() => {
    const { branch, head } = this.status();
    if (branch === null) return `${this.name()}\nNessun branch attivo: un commit fatto qui non starebbe in nessun branch`;
    return `${branch}\n${head === null ? 'Branch attivo, ancora senza commit' : 'Branch attivo'}`;
  });

  protected readonly options = computed<Option[]>(() => {
    const status = this.status();
    const infos = new Map((this.view().branches.value() ?? []).map((b) => [b.ref, b]));
    const refs = this.view().log.refs();
    const trunk = status.integration && shortRef(status.integration);
    const locals = [...new Set([...refs.filter((r) => r.startsWith('refs/heads/')), ...infos.keys()])];
    const names = new Set(locals.map(refName));
    const followed = new Set([...infos.values()].map((b) => b.upstream));
    const rank = (o: Option) => (o.current ? 0 : o.name === trunk ? 1 : 2);
    const options = locals.map((ref): Option => {
      const [name, info] = [refName(ref), infos.get(ref)];
      const current = name === status.branch;
      const there = !current && info?.worktree ? { path: info.worktree, repo: this.store.repos().find((r) => isOpenIn(info, r))?.id ?? null } : null;
      // Del branch di integrazione allineato non c'è nulla da dire: "inviato" farebbe pensare a commit da integrare.
      const state = !info || (name === trunk && info.state === 'pushed') ? null : stateOf(info, false);
      return { ref, name, current, state, elsewhere: there, icon: there ? 'worktree' : 'branch', about: [name, state && `${stateText(state)}: ${state.meaning}`, there && `Aperto in ${there.path}`].filter(Boolean).join('\n') };
    });
    const remote = refs.filter((r) => r.startsWith('refs/remotes/') && !r.endsWith('/HEAD') && !names.has(shortRef(r)) && !followed.has(r)).map((ref): Option => (
      { ref, name: refName(ref), icon: 'cloud', current: false, elsewhere: null, state: { kind: 'remote', tone: 'neutral', icon: 'cloud', text: 'solo sul remoto', meaning: '' }, about: `${refName(ref)}\nSolo sul remoto: passandoci nasce un branch locale che lo segue` }));
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return [...options.toSorted((a, b) => rank(a) - rank(b)), ...remote].filter((o) => words.every((w) => o.name.toLowerCase().includes(w)));
  });
  protected readonly rows = new RowWindow(() => this.options().length, (n) => n * HEIGHT);
  protected readonly shown = computed(() => {
    const { first, last } = this.rows.range();
    return this.options().slice(first, last).map((option, n) => ({ ...option, index: first + n }));
  });
  protected readonly shownHeight = computed(() => Math.min(VISIBLE, this.options().length) * HEIGHT);

  protected stopped(option: Option): boolean { return option.elsewhere ? option.elsewhere.repo === null : !option.current && this.locked() !== ''; }
  protected toggle(): void { if (this.open()) this.close(); else this.show(); }

  protected show(): void {
    this.query.set('');
    this.at.set(0);
    this.rows.top.set(0);
    this.open.set(true);
    afterNextRender({ write: () => this.field()?.focus() }, { injector: this.injector });
  }

  private close(): void {
    this.open.set(false);
    this.trigger().nativeElement.focus();
  }

  protected outside(event: MouseEvent): void { if (!this.trigger().nativeElement.contains(event.target as Node)) this.open.set(false); }

  protected search(text: string): void {
    this.query.set(text);
    this.at.set(0);
    this.scroller()?.scrollTo(0);
  }

  protected pick(option: Option, event?: MouseEvent): void {
    // Il secondo clic di un doppio clic sul pulsante cadrebbe sul menù appena aperto.
    if (this.stopped(option) || (event && event.detail > 1)) return;
    this.close();
    if (option.current) return;
    if (option.elsewhere?.repo) { this.store.openRepo(option.elsewhere.repo); return; }
    this.ops.start(this.view().ws, this.view().repo, { op: 'switch', ref: option.ref }, 'top');
  }

  protected key(event: KeyboardEvent): void {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.close(); return; }
    if (event.key === 'Tab') { this.close(); return; }
    if (event.key === 'Enter') {
      event.preventDefault();
      const option = this.options()[this.at()];
      if (option && !event.repeat) this.pick(option);
      return;
    }
    const to = /^(Home|End)$/.test(event.key) ? null : rowFor(event, this.at(), this.options().length, this.rows.page());
    if (to === null) return;
    event.preventDefault();
    this.at.set(to);
    this.scroller()?.scrollToRow(to);
  }
}
