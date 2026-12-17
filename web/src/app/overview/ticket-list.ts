import { Dialog } from '@angular/cdk/dialog';
import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { NgTemplateOutlet } from '@angular/common';
import { afterNextRender, Component, ElementRef, inject, Injector, input, resource, signal, viewChild } from '@angular/core';
import type { GroupAction, GroupTarget } from '../../../../shared/api';
import { fitBranch, plural } from '../core/repos';
import { Store } from '../core/store';
import { ask } from '../ui/confirm';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { GroupDialog } from './group-dialog';
import { OverviewMemory } from './memory';
import { StateBadge } from './state-badge';
import type { Actions, BranchRow, TicketCard } from './tickets-view';

/** Oltre questo numero le tab non si aprono senza chiedere. */
const MANY_TABS = 8;
/** Quanti caratteri di un branch entrano nella sua colonna, larga e stretta. */
const ROOM = 52;
const ROOM_NARROW = 19;

/** Commit del branch di integrazione che sembra aver portato il branch: il titolo arriva dopo l'hash. */
@Component({
  selector: 'app-found-commit',
  template: `<span class="mono">{{ sha().slice(0, 8) }}</span> @if (subject.value(); as text) { «{{ text }}» }`,
  styles: `.mono { color: var(--text); }`,
})
class FoundCommit {
  private readonly memory = inject(OverviewMemory);
  readonly ws = input.required<string>();
  readonly row = input.required<BranchRow>();
  readonly sha = input.required<string>();
  protected readonly subject = resource({ params: () => ({ ws: this.ws(), repo: this.row().repo.id, sha: this.sha() }), loader: ({ params }) => this.memory.subject(params.ws, params.repo, params.sha) });
}

@Component({
  selector: 'app-ticket-list',
  imports: [Badge, Busy, CdkMenu, CdkMenuItem, CdkMenuTrigger, FoundCommit, Hint, Icon, NgTemplateOutlet, StateBadge],
  template: `
    @for (card of cards(); track card.code) {
      @let open = isOpen(card);
      <section class="card" [class.grouped]="card.grouped" [attr.data-ticket]="card.code" [attr.aria-labelledby]="'ticket-' + $index">
        <div class="head">
          <h2 [id]="'ticket-' + $index">
            <button type="button" class="toggle" [attr.aria-expanded]="open" (click)="toggle(card, open)">
              <app-icon [name]="open ? 'expand' : 'right'" />
              @if (card.code) { <span class="code">{{ card.code }}</span> }
              @if (card.title) { <span class="title">{{ card.title }}</span> }
              <span class="count">{{ repositories(card.repos) }}@if (card.closed) { · concluso}</span>
            </button>
          </h2>
          @if (card.closed) { <app-badge icon="check">tutto in {{ card.integration }}</app-badge> }
          @if (!card.closed || open) {
            <button type="button" class="button quiet" [appHint]="'Apri in tab ' + repositories(card.open.length)" [attr.aria-label]="'Apri in tab ' + repositories(card.open.length) + ' di ' + card.name" (click)="openTabs(card)"><app-icon name="open" /><span class="wide">Apri in tab</span></button>
            <ng-container [ngTemplateOutlet]="more" [ngTemplateOutletContext]="{ $implicit: card, code: card.code }" />
          }
          @if (card.push.length) { <ng-container [ngTemplateOutlet]="push" [ngTemplateOutletContext]="{ $implicit: card, code: card.code }" /> }
        </div>
        @if (open) {
          @for (group of card.groups; track group.name) {
            @if (card.grouped && group.rows.length > 1) {
              <div class="group">
                <app-icon class="small" name="branch" /><h3 class="mono">{{ group.name }}</h3><span class="count">{{ repositories(group.rows.length) }}</span><span class="grow"></span>
                <ng-container [ngTemplateOutlet]="more" [ngTemplateOutletContext]="{ $implicit: group, code: card.code }" />
                @if (group.push.length) { <ng-container [ngTemplateOutlet]="push" [ngTemplateOutletContext]="{ $implicit: group, code: card.code }" /> }
              </div>
            }
            <ul>
              @for (row of group.rows; track row.key) {
                <ng-container [ngTemplateOutlet]="line" [ngTemplateOutletContext]="{ $implicit: row, alone: card.grouped && group.rows.length === 1 ? group : null, titled: card.grouped && group.rows.length > 1, code: card.code }" />
              }
            </ul>
          }
          @if (card.remote.length) {
            @let all = isShown(card);
            <button type="button" class="others" [attr.aria-expanded]="all" (click)="store.setOpen('remote:' + card.code, !all, false)">
              <app-icon name="cloud" /><span>{{ card.groups.length ? 'altri ' : '' }}{{ card.remote.length }} branch solo sul remoto</span><app-icon [name]="all ? 'expand' : 'right'" />
            </button>
            @if (all) {
              <ul>@for (row of card.remote; track row.key) { <ng-container [ngTemplateOutlet]="line" [ngTemplateOutletContext]="{ $implicit: row, alone: null, titled: false, code: card.code }" /> }</ul>
            }
          }
        }
      </section>
    }

    <ng-template #line let-row let-alone="alone" let-titled="titled" let-code="code">
      <li [attr.data-branch]="row.key">
        <app-icon [name]="row.worktree ? 'worktree' : 'repo'" />
        <span class="what"><span class="name">{{ row.name }}</span> @if (row.place) { <span class="place">{{ row.place }}</span> }</span>
        <span class="mono branch">@if (!titled) { <span class="wide">{{ fit(row.branchName, room) }}</span><span class="narrow">{{ fit(row.branchName, roomNarrow) }}</span> }</span>
        <span><app-state-badge [state]="row.state" /></span>
        <span class="muted">{{ row.missing }}</span>
        <span class="muted">{{ row.late }}</span>
        <button type="button" class="open" [attr.aria-label]="row.label" [attr.aria-description]="row.state.meaning" [appHint]="hintOf(row)" (click)="store.openBranches([{ repo: row.open, ref: row.branch.ref }])"></button>
        <span class="tail">
          @if (alone?.push.length) {
            <button type="button" class="button bare small" [attr.aria-label]="'Push di ' + row.branchName" [appHint]="'Push di ' + row.branchName" (click)="run('push', alone, code)"><app-icon name="up" /></button>
          }
          <app-icon name="right" />
        </span>
        @if (row.state.kind === 'check') {
          <p class="note">
            <span>@if (row.branch.hint; as sha) { In {{ row.integration }} c’è un commit che gli somiglia: <app-found-commit [ws]="ws()" [row]="row" [sha]="sha" /> } @else if (row.searching) { Cerco questi commit in {{ row.integration }}… } @else { Il branch remoto non c’è più e in {{ row.integration }} non c’è traccia di questi commit. }</span>
            <button type="button" class="button quiet" [appBusy]="saving() === row.key" [attr.aria-label]="'Segna concluso ' + row.branchName + ' in ' + row.name" (click)="mark(row, true)"><app-icon name="check" />Segna concluso</button>
          </p>
        } @else if (row.marked) {
          <p class="note">
            <span>Segnato concluso da te.</span>
            <button type="button" class="button quiet" [appBusy]="saving() === row.key" [attr.aria-label]="'Togli il segno a ' + row.branchName + ' in ' + row.name" (click)="mark(row, false)"><app-icon name="undo" />Togli il segno</button>
          </p>
        }
      </li>
    </ng-template>

    <ng-template #push let-on let-code="code">
      <button type="button" class="button small" [attr.aria-label]="'Push di ' + on.name + ': ' + branches(on.pushes)" (click)="run('push', on, code)"><app-icon name="up" />Push @if (on.pushes) { <span class="number">{{ on.pushes }}</span> }</button>
    </ng-template>

    <ng-template #more let-on let-code="code">
      <button type="button" class="button quiet dots" [cdkMenuTriggerFor]="menu" [cdkMenuTriggerData]="{ $implicit: on, code }" [attr.aria-label]="'Altre azioni per ' + on.name" appHint="Fetch e pull"><app-icon name="dots" /></button>
    </ng-template>
    <ng-template #menu let-on let-code="code">
      <div class="menu" cdkMenu>
        <button type="button" cdkMenuItem (cdkMenuItemTriggered)="run('fetch', on, code)"><app-icon name="sync" />Fetch di {{ repositories(on.fetch.length) }}</button>
        @if (on.pull.length) { <button type="button" cdkMenuItem (cdkMenuItemTriggered)="run('pull', on, code)"><app-icon name="down" /><span class="grow">Pull di {{ branches(on.pull.length) }}</span>@if (on.pulls) { <app-badge tone="down" icon="down">{{ on.pulls }}</app-badge> }</button> }
      </div>
    </ng-template>

    @if (told(); as said) {
      <div class="told" role="status">
        <app-icon name="check" /><span><span class="mono">{{ said.branchName }}</span> in {{ said.name }} è segnato concluso.</span>
        <button type="button" class="button quiet" #undo (click)="mark(said, false)"><app-icon name="undo" />Annulla</button>
        <button type="button" class="button bare small" aria-label="Chiudi l’avviso" appHint="Chiudi l’avviso" (click)="told.set(null)"><app-icon class="small" name="x" /></button>
      </div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 12px; }
    .head { display: flex; align-items: center; gap: 8px; height: 46px; padding-right: 10px; }
    .head > :not(h2) { flex: none; }
    h2 { flex: 1 1 0; min-width: 0; height: 100%; }
    .toggle { display: flex; align-items: center; gap: 10px; width: 100%; height: 100%; padding: 0 0 0 12px; border: 0; background: none; text-align: left; white-space: nowrap; }
    .narrow { display: none; }
    .toggle > app-icon { color: var(--faint); }
    .code { flex: none; padding: 3px 8px; border-radius: var(--radius-small); background: var(--accent-bg); color: var(--accent); font-size: 12px; font-weight: 700; }
    .title { min-width: 0; overflow: hidden; font-size: 13.5px; font-weight: 640; text-overflow: ellipsis; }
    .count { flex: none; color: var(--muted); font-weight: 400; }
    .dots { width: 28px; padding: 0; }
    li, .others { --side: 14px; display: grid; grid-template-columns: 18px 232px minmax(150px, 1fr) 150px 132px 84px 24px; grid-template-rows: 36px; column-gap: 12px; align-items: center; padding: 0 var(--side); border-top: 1px solid var(--line2); }
    .grouped li { grid-template-columns: 18px 232px minmax(150px, 1fr) 150px 132px 56px 52px; }
    li { position: relative; }
    li:hover { background: var(--hover); }
    li > app-icon, .others > app-icon { color: var(--faint); }
    li > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .name { font-weight: 600; }
    .place { margin-left: .35em; color: var(--faint); }
    .branch { color: var(--muted); }
    /* Tutta la riga apre il repository; gli altri pulsanti le stanno sopra. */
    .open { position: absolute; inset: 0; border: 0; background: none; }
    .tail { display: flex; align-items: center; justify-content: flex-end; gap: 6px; color: var(--faint); }
    .tail .button, .note .button { position: relative; }
    .note { display: flex; grid-column: 2 / -1; align-items: center; gap: 10px; min-width: 0; min-height: 26px; margin-top: -6px; padding-bottom: 5px; color: var(--muted); font-size: 12px; }
    .note > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .note .button { height: 26px; color: var(--accent); }
    .group { display: flex; align-items: center; gap: 8px; height: 38px; padding: 0 10px 0 17px; border-top: 1px solid var(--line2); background: var(--panel2); }
    .group app-icon { color: var(--faint); }
    .group h3 { min-width: 0; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
    .others { display: flex; gap: 12px; width: 100%; height: 37px; border: 0; border-top: 1px solid var(--line2); background: none; color: var(--muted); text-align: left; }
    .others:hover { background: var(--hover); color: var(--text); }
    .others > app-icon:first-child { margin-right: 3px; }
    .told { position: sticky; bottom: 0; display: flex; align-items: center; align-self: center; gap: 8px; max-width: 100%; height: 40px; padding: 0 8px 0 14px; border-radius: 10px; background: var(--panel); box-shadow: var(--shadow-float), 0 0 0 1px var(--line); white-space: nowrap; }
    .told > app-icon { color: var(--up); }
    .told > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .told .quiet { color: var(--accent); }
    @container overview (width < 900px) {
      li { grid-template-columns: 18px minmax(120px, 1fr) minmax(90px, 1fr) 142px 118px 54px 18px; column-gap: 8px; }
      .grouped li { grid-template-columns: 18px minmax(120px, 1fr) minmax(90px, 1fr) 142px 118px 54px 44px; }
      .wide { display: none; }
      .narrow { display: inline; }
      .head .quiet { width: 28px; padding: 0; }
      .note > span { white-space: normal; }
    }
  `,
})
export class TicketList {
  readonly cards = input.required<readonly TicketCard[]>();
  readonly ws = input.required<string>();
  protected readonly store = inject(Store);
  private readonly groups = inject(GroupDialog);
  private readonly dialog = inject(Dialog);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly undo = viewChild<ElementRef<HTMLElement>>('undo');
  protected readonly told = signal<BranchRow | null>(null);
  protected readonly saving = signal<string | null>(null);

  protected readonly fit = fitBranch;
  protected readonly room = ROOM;
  protected readonly roomNarrow = ROOM_NARROW;
  protected readonly repositories = (count: number) => plural(count, 'repository', 'repository');
  protected readonly branches = (count: number) => plural(count, 'branch', 'branch');
  protected isOpen(card: TicketCard): boolean { return this.store.open()[`ticket:${card.code}`] ?? !card.closed; }
  protected isShown(card: TicketCard): boolean { return this.store.open()[`remote:${card.code}`] ?? false; }
  protected toggle(card: TicketCard, open: boolean): void { this.store.setOpen(`ticket:${card.code}`, !open, !card.closed); }

  protected hintOf(row: BranchRow): string {
    return [`${row.name}${row.place ? ` in ${row.place}` : ''}`, row.branchName, `${row.state.text}: ${row.state.meaning.charAt(0).toLowerCase()}${row.state.meaning.slice(1)}`, row.late && `In ${row.integration} ci sono ${row.branch.late} commit che il branch non ha`].filter(Boolean).join('\n');
  }

  protected run(action: GroupAction, on: Actions, code: string): void {
    const targets: GroupTarget[] = on[action];
    this.groups.open(action, targets, on.name, () => this.host.nativeElement.querySelector(`[data-ticket="${CSS.escape(code)}"] .toggle`));
  }

  protected async openTabs(card: TicketCard): Promise<void> {
    const count = card.open.length;
    const sure = count <= MANY_TABS || await ask(this.dialog, { heading: `Aprire ${count} tab?`, text: `${card.name} riguarda ${count} repository: si apre una tab per ciascuno.`, action: `Apri ${count} tab` });
    if (sure) this.store.openBranches(card.open);
  }

  protected async mark(row: BranchRow, done: boolean): Promise<void> {
    if (this.saving() !== null) return;
    this.saving.set(row.key);
    const saved = await this.store.setDone(row.repo, row.branch.ref, done ? row.branch.sha : null);
    this.saving.set(null);
    if (!saved) return;
    this.told.set(done ? row : null);
    // Il pulsante appena premuto sparisce.
    const next = () => (done ? this.undo()?.nativeElement : this.host.nativeElement.querySelector<HTMLElement>(`[data-branch="${CSS.escape(row.key)}"] .open`));
    afterNextRender({ write: () => next()?.focus({ preventScroll: true }) }, { injector: this.injector });
  }
}
