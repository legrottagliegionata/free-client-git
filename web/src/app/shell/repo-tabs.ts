import { CdkDrag, CdkDropList, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { afterNextRender, afterRenderEffect, Component, computed, ElementRef, inject, Injector } from '@angular/core';
import type { RepoId } from '../../../../shared/api';
import { branchText, marksOf, placesOf } from '../core/repos';
import { Store } from '../core/store';
import { Marks } from './marks';
import { HORIZONTAL, moveFocus } from './tab-keys';

@Component({
  selector: 'app-repo-tabs',
  imports: [CdkDrag, CdkDropList, Marks],
  template: `
    <button type="button" class="icon" aria-controls="repositories" [attr.aria-expanded]="store.sidebar()"
      aria-label="Elenco dei repository" [title]="store.sidebar() ? 'Nascondi i repository' : 'Mostra i repository'"
      (click)="store.setSidebar(!store.sidebar())">☰</button>
    <div class="tabs" role="tablist" aria-label="Repository aperti" #list
      cdkDropList cdkDropListOrientation="horizontal" (cdkDropListDropped)="drop($event)" (keydown)="key($event, list)">
      <button type="button" role="tab" class="open fixed" id="tab-overview" aria-controls="tab-panel"
        [attr.aria-selected]="store.activeTab() === 'overview'" [tabindex]="store.activeTab() === 'overview' ? 0 : -1"
        (click)="store.activate('overview')">Panoramica</button>
      @for (tab of tabs(); track tab.id) {
        <div class="tab" role="presentation" cdkDrag cdkDragLockAxis="x" [class.active]="tab.id === store.activeTab()" (auxclick)="middle($event, tab.id)">
          <button type="button" role="tab" class="open" aria-controls="tab-panel" [id]="'tab-' + tab.id" [attr.data-repo]="tab.id" [title]="tab.path"
            [attr.aria-selected]="tab.id === store.activeTab()" [tabindex]="tab.id === store.activeTab() ? 0 : -1"
            (click)="store.activate(tab.id)">
            <span class="name">{{ tab.name }}</span>
            @if (tab.detail) { <span class="detail">{{ tab.detail }}</span> }
            <app-marks [marks]="tab.marks" />
          </button>
          <button type="button" class="icon close" tabindex="-1" [attr.aria-label]="'Chiudi ' + tab.name" (click)="close(tab.id)">×</button>
        </div>
      }
    </div>
  `,
  styles: `
    :host { display: flex; align-items: stretch; gap: 4px; height: 36px; padding: 0 10px; border-bottom: 1px solid var(--line); }
    .icon { align-self: center; }
    .tabs { display: flex; flex: 1; min-width: 0; overflow-x: auto; scrollbar-width: thin; }
    .tab { display: flex; flex: none; align-items: center; max-width: 300px; border-right: 1px solid var(--line); background: var(--bg); }
    .open { display: flex; flex: 1; align-items: center; gap: 7px; min-width: 0; height: 100%; padding: 0 2px 0 12px; border: 0; border-bottom: 2px solid transparent; border-top: 2px solid transparent; background: none; color: var(--muted); white-space: nowrap; }
    .fixed { flex: none; padding: 0 14px; border-right: 1px solid var(--line); }
    .name { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; }
    .detail { flex: 0 3 auto; overflow: hidden; text-overflow: ellipsis; font-size: 12px; color: var(--muted); }
    .open:hover, .open[aria-selected=true] { color: var(--text); }
    .open[aria-selected=true] { border-bottom-color: var(--accent); font-weight: 600; }
    .close { width: 22px; height: 22px; margin-right: 5px; }
  `,
})
export class RepoTabs {
  protected readonly store = inject(Store);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly tabs = computed(() => {
    const repos = this.store.repos();
    const places = placesOf(repos);
    return this.store.tabs().flatMap((id) => {
      const repo = repos.find((r) => r.id === id);
      if (!repo) return [];
      const status = this.store.status().get(id);
      // Un worktree si riconosce dal branch, ma lo stesso branch c'è spesso in più repository.
      const main = repo.main === null ? undefined : repos.find((r) => r.id === repo.main);
      const name = main?.name ?? repo.name;
      return [{ id, path: repo.path, name, detail: main ? branchText(status) ?? repo.name : places.get(id) ?? null, marks: marksOf(repo, status).filter((m) => m.kind !== 'other') }];
    });
  });

  constructor() {
    afterRenderEffect({
      write: () => {
        this.tabs().length;
        this.element(this.store.activeTab())?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      },
    });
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

  protected drop(event: CdkDragDrop<unknown>): void {
    this.store.moveTab(this.store.tabs()[event.previousIndex]!, event.currentIndex);
  }

  private element(tab: string): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(`#tab-${CSS.escape(tab)}`);
  }
}
