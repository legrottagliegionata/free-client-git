import { Dialog } from '@angular/cdk/dialog';
import { CdkDrag, CdkDropList, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { CdkMenu, CdkMenuItem, CdkMenuTrigger } from '@angular/cdk/menu';
import { afterRenderEffect, Component, computed, DestroyRef, ElementRef, inject, signal, viewChild } from '@angular/core';
import type { Workspace } from '../../../../shared/api';
import type { Mark } from '../core/repos';
import { Store } from '../core/store';
import { Marks } from './marks';
import { HORIZONTAL, moveFocus } from './tab-keys';
import { WorkspaceSettings } from './workspace-settings';
import { WorkspaceSetup } from './workspace-setup';

const ADD_WIDTH = 32;
const MENU_WIDTH = 56;
const GAP = 4;

/** Indici delle tab che entrano nello spazio dato: le prime nell'ordine, e sempre quella attiva. */
export function fitTabs(widths: readonly number[], available: number, active: number, menu: number): number[] {
  const all = widths.map((_, n) => n);
  const total = widths.reduce((sum, w) => sum + w, 0);
  if (total <= available) return all;
  let room = available - menu - (widths[active] ?? 0);
  const shown = new Set([active]);
  for (const n of all) {
    if (n === active) continue;
    room -= widths[n]!;
    if (room < 0) break;
    shown.add(n);
  }
  return all.filter((n) => shown.has(n));
}

interface Item { ws: Workspace; marks: Mark[]; label: string }

@Component({
  selector: 'app-workspace-tabs',
  imports: [CdkDrag, CdkDropList, CdkMenu, CdkMenuItem, CdkMenuTrigger, Marks],
  template: `
    <div class="strip" #strip>
      <div class="tabs" role="tablist" aria-label="Workspace" #list
        cdkDropList cdkDropListOrientation="horizontal" (cdkDropListDropped)="drop($event)" (keydown)="roam($event, list)">
        @for (item of visible(); track item.ws.id) {
          <button type="button" role="tab" class="tab" cdkDrag cdkDragLockAxis="x" aria-controls="workspace-panel"
            [id]="'ws-' + item.ws.id" [title]="item.label" [attr.aria-label]="item.label"
            [attr.aria-selected]="item.ws.id === store.active()?.id" [tabindex]="item.ws.id === store.active()?.id ? 0 : -1"
            (click)="store.selectWorkspace(item.ws.id)">
            <span class="name">{{ item.ws.name }}</span> <app-marks [marks]="item.marks" />
          </button>
        }
      </div>
      @if (hidden().length) {
        <button type="button" class="icon more" [cdkMenuTriggerFor]="more" [attr.aria-label]="'Altri workspace: ' + hidden().length">⋯ {{ hidden().length }}</button>
      }
      <button type="button" class="icon" aria-label="Aggiungi workspace" title="Aggiungi workspace" (click)="add()">+</button>
    </div>
    <button type="button" class="button" title="Rileggi lo stato di tutti i repository" [attr.aria-busy]="store.refreshing()" (click)="store.refresh()">Aggiorna</button>
    <button type="button" class="icon" aria-label="Impostazioni del workspace" title="Impostazioni del workspace" (click)="settings()">⚙</button>

    <div class="ruler" aria-hidden="true" #ruler>
      @for (item of items(); track item.ws.id) {
        <span class="tab"><span class="name">{{ item.ws.name }}</span> <app-marks [marks]="item.marks" /></span>
      }
    </div>

    <ng-template #more>
      <div class="menu" cdkMenu>
        @for (item of hidden(); track item.ws.id) {
          <button type="button" cdkMenuItem [attr.aria-label]="item.label" (cdkMenuItemTriggered)="store.selectWorkspace(item.ws.id)">
            <span>{{ item.ws.name }}</span> <app-marks [marks]="item.marks" />
          </button>
        }
      </div>
    </ng-template>
  `,
  styles: `
    :host { position: relative; display: flex; align-items: center; gap: 6px; height: 42px; padding: 0 10px; border-bottom: 1px solid var(--line); background: var(--side); }
    .strip { display: flex; flex: 1; align-items: center; gap: 4px; min-width: 0; }
    .tabs { display: flex; gap: 4px; min-width: 0; }
    .tab { display: inline-flex; flex: none; align-items: center; gap: 8px; max-width: 240px; height: 30px; padding: 0 12px; border: 1px solid transparent; border-radius: 7px; background: none; color: var(--muted); white-space: nowrap; }
    .name { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
    .tab:hover { background: color-mix(in srgb, var(--select) 55%, transparent); color: var(--text); }
    .tab[aria-selected=true] { border-color: var(--accent); background: var(--select); color: var(--text); }
    .more { width: auto; padding: 0 8px; font-size: 13px; }
    .button[aria-busy=true] { color: var(--muted); }
    .ruler { position: absolute; top: 0; left: 0; display: flex; gap: 4px; width: 0; height: 0; overflow: hidden; visibility: hidden; }
  `,
})
export class WorkspaceTabs {
  protected readonly store = inject(Store);
  private readonly dialog = inject(Dialog);
  private readonly strip = viewChild.required<ElementRef<HTMLElement>>('strip');
  private readonly ruler = viewChild.required<ElementRef<HTMLElement>>('ruler');
  private readonly available = signal(Infinity);
  private readonly widths = signal<readonly number[]>([], { equal: (a, b) => a.length === b.length && a.every((w, n) => w === b[n]) });

  protected readonly items = computed<Item[]>(() => this.store.workspaces().map((ws) => {
    const totals = this.store.totals().get(ws.id);
    const marks: Mark[] = [];
    if (totals?.push) marks.push({ kind: 'push', text: `↑${totals.push}`, title: `${totals.push} repository con commit da inviare` });
    if (totals?.dirty) marks.push({ kind: 'dirty', text: `±${totals.dirty}`, title: `${totals.dirty} repository con modifiche` });
    return { ws, marks, label: [ws.name, ...marks.map((m) => m.title)].join(', ') };
  }));
  private readonly shown = computed(() => {
    const items = this.items();
    const widths = this.widths();
    // Finché le misure non ci sono (prima volta, o workspace appena aggiunto) si mostrano tutte.
    if (widths.length !== items.length) return new Set(items);
    const active = items.findIndex((i) => i.ws.id === this.store.active()?.id);
    return new Set(fitTabs(widths, this.available(), active, MENU_WIDTH).map((n) => items[n]!));
  });
  protected readonly visible = computed(() => this.items().filter((i) => this.shown().has(i)));
  protected readonly hidden = computed(() => this.items().filter((i) => !this.shown().has(i)));

  constructor() {
    // Larghezza 0: la pagina non è ancora disposta.
    const observer = new ResizeObserver(() => this.available.set((this.strip().nativeElement.clientWidth || Infinity) - ADD_WIDTH));
    inject(DestroyRef).onDestroy(() => observer.disconnect());
    afterRenderEffect({ earlyRead: () => observer.observe(this.strip().nativeElement) });
    afterRenderEffect({
      earlyRead: () => {
        this.items();
        this.widths.set([...this.ruler().nativeElement.children].map((tab) => (tab as HTMLElement).offsetWidth + GAP));
      },
    });
  }

  protected roam(event: KeyboardEvent, list: HTMLElement): void {
    moveFocus(event, [...list.querySelectorAll<HTMLElement>('[role=tab]')], HORIZONTAL);
  }

  protected drop(event: CdkDragDrop<unknown>): void {
    if (event.previousIndex === event.currentIndex) return;
    const ids = this.visible().map((i) => i.ws.id);
    const [moved] = ids.splice(event.previousIndex, 1);
    void this.store.moveWorkspace(moved!, ids[event.currentIndex] ?? this.after(ids.at(-1)!, moved!));
  }

  /** Lasciato per ultimo tra quelli visibili: va subito dopo il vicino, prima di quelli finiti nel menù. */
  private after(id: string, moved: string): string | null {
    const all = this.store.workspaces().map((w) => w.id).filter((w) => w !== moved);
    return all[all.indexOf(id) + 1] ?? null;
  }

  protected add(): void {
    this.dialog.open(WorkspaceSetup, { panelClass: 'dialog', width: '640px', maxWidth: '94vw', ariaLabel: 'Aggiungi workspace' });
  }

  protected settings(): void {
    this.dialog.open(WorkspaceSettings, { panelClass: 'dialog', width: '820px', maxWidth: '94vw', ariaLabelledBy: 'settings-title', disableClose: true });
  }
}
