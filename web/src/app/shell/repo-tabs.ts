import { CdkDrag, CdkDropList, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { afterNextRender, afterRenderEffect, Component, computed, DestroyRef, ElementRef, inject, Injector, signal, viewChild } from '@angular/core';
import type { RepoId } from '../../../../shared/api';
import { branchText, marksOf, placesOf, shortBranch } from '../core/repos';
import { Store } from '../core/store';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { HORIZONTAL, moveFocus } from './tab-keys';

/** Quanto si scorre con una freccia, rispetto alla parte visibile. */
const STEP = 0.7;

@Component({
  selector: 'app-repo-tabs',
  imports: [CdkDrag, CdkDropList, Hint, Icon],
  template: `
    <button type="button" class="button bare small" aria-controls="repositories" [attr.aria-expanded]="store.sidebar()"
      aria-label="Elenco dei repository" [appHint]="store.sidebar() ? 'Nascondi i repository' : 'Mostra i repository'"
      (click)="store.setSidebar(!store.sidebar())"><app-icon name="sidebar" /></button>
    <div class="tabs" role="tablist" aria-label="Repository aperti" #list (keydown)="key($event, list)">
      <button type="button" role="tab" class="tab open" id="tab-overview" aria-controls="tab-panel"
        [attr.aria-selected]="store.activeTab() === 'overview'" [tabindex]="store.activeTab() === 'overview' ? 0 : -1"
        (click)="store.activate('overview')"><app-icon name="overview" />Panoramica</button>
      <div class="scroller" role="presentation" cdkDropList cdkDropListOrientation="horizontal" (cdkDropListDropped)="drop($event)" #scroller
        [class.before]="hidden().before" [class.after]="hidden().after" (scroll)="measure()" (wheel)="wheel($event, scroller)">
        @for (tab of tabs(); track tab.id) {
          <div class="tab" role="presentation" cdkDrag cdkDragLockAxis="x" [class.active]="tab.id === store.activeTab()" [class.cut]="tab.id === cut()" (auxclick)="middle($event, tab.id)">
            <button type="button" role="tab" class="open" aria-controls="tab-panel" [id]="'tab-' + tab.id" [attr.data-repo]="tab.id" [appHint]="tab.hint" [attr.aria-label]="tab.label" [attr.aria-description]="tab.path"
              [attr.aria-selected]="tab.id === store.activeTab()" [tabindex]="tab.id === store.activeTab() ? 0 : -1"
              (click)="store.activate(tab.id)">
              <app-icon [name]="tab.missing ? 'warn' : tab.worktree ? 'worktree' : 'repo'" />
              <span class="name">{{ tab.name }}</span>
              @if (tab.detail) { <span class="detail">{{ tab.detail }}</span> }
            </button>
            <button type="button" class="button bare small close" tabindex="-1" [attr.aria-label]="'Chiudi ' + tab.name" appHint="Chiudi la tab" (click)="close(tab.id)"><app-icon class="small" name="x" /></button>
          </div>
        }
      </div>
    </div>
    @if (hidden().before || hidden().after) {
      <div class="arrows">
        <button type="button" class="button bare small" tabindex="-1" aria-label="Tab precedenti" appHint="Tab precedenti" [attr.aria-disabled]="hidden().before ? null : true" (click)="slide(-1)"><app-icon name="left" /></button>
        <button type="button" class="button bare small" tabindex="-1" aria-label="Tab successive" appHint="Tab successive" [attr.aria-disabled]="hidden().after ? null : true" (click)="slide(1)"><app-icon name="right" /></button>
      </div>
    }
  `,
  styles: `
    /* La riga in basso è un'ombra della barra: la tab attiva la copre e si unisce al contenuto. */
    :host { display: flex; flex: none; align-items: center; gap: 4px; height: 38px; padding: 0 8px; background: var(--chrome); box-shadow: inset 0 -1px var(--line); }
    .tabs { display: flex; flex: 1; align-self: stretch; gap: 3px; min-width: 0; padding-left: 1px; }
    .scroller { display: flex; flex: 1; gap: 3px; min-width: 0; padding: 0 1px; overflow-x: auto; scroll-padding-inline: 36px; scrollbar-width: none; }
    .scroller.before { mask-image: linear-gradient(to right, transparent, black 36px); }
    .scroller.after { mask-image: linear-gradient(to left, transparent, black 36px); }
    .scroller.before.after { mask-image: linear-gradient(to right, transparent, black 36px calc(100% - 36px), transparent); }
    .tab { display: flex; flex: none; align-items: center; max-width: 280px; margin-top: 5px; border-radius: 8px 8px 0 0; color: var(--muted); }
    .tab:hover { background: var(--hover); color: var(--text); }
    .tab:is(.active, [aria-selected=true]) { background: var(--panel); color: var(--text); box-shadow: 0 0 0 1px var(--line), inset 0 2px var(--accent); clip-path: inset(-2px -2px 0); }
    .open { display: flex; align-items: center; gap: 7px; min-width: 0; height: 33px; padding: 0 10px; border: 0; background: none; font-weight: 500; white-space: nowrap; }
    .tab > .open { flex: 1; padding-right: 2px; color: inherit; }
    .open[aria-selected=true] { font-weight: 620; }
    .open:focus-visible { border-radius: 8px; outline-offset: -3px; }
    .name { overflow: hidden; text-overflow: ellipsis; }
    .name:not(:last-child) { flex: none; max-width: 140px; }
    .detail { overflow: hidden; color: var(--muted); font-weight: 400; text-overflow: ellipsis; }
    .close { width: 20px; height: 20px; margin-right: 6px; color: var(--faint); }
    /* Di una tab che comincia fuori vista resterebbe la sola x, che sembrerebbe quella della Panoramica. */
    .cut .close { visibility: hidden; }
    .tab.cdk-drag-preview { background: var(--panel); color: var(--text); border-radius: var(--radius); }
    .arrows { display: flex; flex: none; }
  `,
  host: { '(window:resize)': 'reveal()' },
})
export class RepoTabs {
  protected readonly store = inject(Store);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');
  /** Da che parte ci sono tab fuori vista. */
  protected readonly hidden = signal({ before: false, after: false }, { equal: (a, b) => a.before === b.before && a.after === b.after });

  protected readonly cut = signal<RepoId | null>(null);

  protected readonly tabs = computed(() => {
    const repos = this.store.repos();
    const places = placesOf(repos);
    return this.store.tabs().flatMap((id) => {
      const missing = this.store.missing(id);
      const repo = missing ?? repos.find((r) => r.id === id);
      if (!repo) return [];
      const status = this.store.status().get(id);
      // Un worktree si riconosce dal branch, ma lo stesso branch c'è spesso in più repository.
      const main = repo.main === null ? undefined : repos.find((r) => r.id === repo.main);
      const name = main?.name ?? repo.name;
      const detail = main ? status?.branch ?? branchText(status) ?? repo.name : places.get(id) ?? null;
      const facts = [detail === null ? name : `${name} ${detail}`, ...(missing ? ['la cartella non esiste più'] : marksOf(repo, status).map((m) => m.title))];
      return [{
        id, name, missing: missing !== null, path: repo.path, worktree: main !== undefined, detail: main && status?.branch ? shortBranch(status.branch) : detail,
        label: facts.join(', '), hint: [...facts, repo.path].join('\n'),
      }];
    });
  });

  constructor() {
    afterRenderEffect({
      write: () => {
        this.tabs().length;
        this.reveal();
      },
      read: () => this.measure(),
    });
    const observer = new ResizeObserver(() => this.measure());
    inject(DestroyRef).onDestroy(() => observer.disconnect());
    afterNextRender({ read: () => observer.observe(this.scroller().nativeElement) });
  }

  protected measure(): void {
    const { scrollLeft, clientWidth, scrollWidth, offsetLeft, children } = this.scroller().nativeElement;
    this.hidden.set({ before: scrollLeft > 1, after: scrollLeft + clientWidth < scrollWidth - 1 });
    const start = offsetLeft + scrollLeft;
    const at = ([...children] as HTMLElement[]).findIndex((tab) => tab.offsetLeft < start - 1 && tab.offsetLeft + tab.offsetWidth > start);
    this.cut.set(this.tabs()[at]?.id ?? null);
  }

  protected slide(by: 1 | -1): void {
    const scroller = this.scroller().nativeElement;
    scroller.scrollLeft += by * scroller.clientWidth * STEP;
  }

  protected reveal(): void {
    // La tab intera: il solo titolo lascerebbe fuori il pulsante di chiusura.
    this.element(this.store.activeTab())?.closest('.tab')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  protected key(event: KeyboardEvent, list: HTMLElement): void {
    const id = (event.target as HTMLElement).dataset['repo'];
    if (event.key === 'Delete' && id) { event.preventDefault(); this.close(id); return; }
    moveFocus(event, [...list.querySelectorAll<HTMLElement>('[role=tab]')], HORIZONTAL);
  }

  protected close(id: RepoId): void {
    this.store.closeTab(id);
    // L'elemento con il fuoco è appena sparito: senza questo il fuoco tornerebbe all'inizio della pagina.
    afterNextRender({ write: () => this.element(this.store.activeTab())?.focus() }, { injector: this.injector });
  }

  protected middle(event: MouseEvent, id: RepoId): void {
    if (event.button === 1) { event.preventDefault(); this.close(id); }
  }

  /** La barra di scorrimento coprirebbe la riga della tab attiva: con un mouse si scorre con la rotella. */
  protected wheel(event: WheelEvent, scroller: HTMLElement): void {
    if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX)) scroller.scrollLeft += event.deltaY;
  }

  protected drop(event: CdkDragDrop<unknown>): void {
    this.store.moveTab(this.store.tabs()[event.previousIndex]!, event.currentIndex);
  }

  private element(tab: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(`#tab-${CSS.escape(tab)}`);
  }
}
