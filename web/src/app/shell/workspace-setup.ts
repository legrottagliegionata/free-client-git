import { DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';
import type { Workspace } from '../../../../shared/api';
import { Api } from '../core/api';
import { Store } from '../core/store';
import { isAbsolutePath } from '../core/workspace-edit';
import { assignColors } from '../core/workspace-mark';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Icon } from '../ui/icon';
import { ChooseFolder } from './choose-folder';
import { WorkspaceMark } from './workspace-mark';

/** Come si apre in un dialogo. */
export const SETUP_DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '660px', maxWidth: '94vw', ariaLabel: 'Aggiungi workspace' };

interface Proposal { ws: Workspace; look: Workspace; name: string; chosen: boolean; known: string | null; itself: boolean }

const parentOf = (folder: string) => /^(.*[^\\/:])[\\/]+[^\\/]+$/.exec(folder)?.[1] ?? null;

/** Il server restituisce il percorso nella forma del sistema: C:\x per c:/x. */
const comparable = (folder: string) => folder.replace(/[\\/]+/g, '/').toLowerCase();

/** Propone un workspace per ogni sottocartella con almeno due repository, e la cartella stessa se li contiene direttamente. È la prima schermata, e il dialogo del pulsante +. */
@Component({
  selector: 'app-workspace-setup',
  imports: [Badge, Busy, ChooseFolder, Empty, Icon, WorkspaceMark],
  template: `
    <header [class.dialog-head]="dialog">
      <div>
        <h1>{{ dialog ? 'Aggiungi workspace' : 'Benvenuto in GitWorkspaces' }}</h1>
        <p>Indica la cartella che contiene i tuoi progetti: GitWorkspaces propone un workspace per ogni sottocartella con almeno due repository.</p>
      </div>
    </header>
    <div class="content">
      <form (submit)="$event.preventDefault(); search(folder.value)">
        <input class="field" name="folder" aria-label="Cartella dei progetti" placeholder="/Users/nome/progetti" autocomplete="off" spellcheck="false" [value]="searched()"
          [attr.aria-invalid]="error() ? true : null" aria-describedby="setup-message" #folder>
        <app-choose-folder (chosen)="search($event)" (failed)="error.set($event)" />
        <button type="submit" class="button" [class.primary]="!proposals()?.length" [appBusy]="busy() === 'search'" [disabled]="busy() === 'create'"><app-icon name="search" />Cerca</button>
      </form>
      <p id="setup-message" role="status" [class.error]="error()">{{ error() ?? (busy() === 'search' ? 'Ricerca dei repository…' : empty() ? 'Qui ci sono meno di due repository. Se hai indicato un solo progetto, prova con la cartella che lo contiene.' : '') }}</p>
      @if (empty() && parent(); as above) { <p><button type="button" class="button above" (click)="search(above)"><app-icon name="folder" />Cerca in {{ above }}</button></p> }
      @if (proposals()?.length) {
        <ul class="card">
          @for (item of proposals(); track item.ws.id) {
            <li [class.off]="!item.chosen">
              <input type="checkbox" [checked]="item.chosen" [disabled]="item.known !== null" [attr.aria-label]="'Crea ' + item.ws.name" (change)="change(item, { chosen: !item.chosen })">
              <app-workspace-mark class="large" [workspace]="{ id: item.look.id, name: item.name || item.look.name }" [color]="colors().get(item.look.id)" />
              <span class="what">
                <input class="field" name="name" [value]="item.name" [disabled]="!item.chosen" [attr.aria-label]="'Nome del workspace per ' + item.ws.roots[0]" #name (input)="change(item, { name: name.value })">
                <span class="path">{{ item.ws.roots[0] }}</span>
              </span>
              @if (item.known !== null) { <app-badge icon="check" class="note"><span>già nel workspace {{ item.known }}</span></app-badge> } @else if (item.itself) { <app-badge icon="folder" class="note"><span>questa cartella, con tutti i suoi repository</span></app-badge> }
            </li>
          }
        </ul>
      } @else if (!dialog && !busy() && !proposals()) {
        <app-empty class="compact" icon="folder" heading="Che cos’è un workspace"><p>Un gruppo di repository che usi insieme: ne vedi branch, modifiche e commit da inviare in un’unica finestra. Potrai sempre cambiarlo o aggiungerne altri.</p></app-empty>
      }
    </div>
    @if (dialog || proposals()?.length) {
      <div class="dialog-foot">
        @if (dialog) { <button type="button" class="button" (click)="dialog.close()">Annulla</button> }
        @if (proposals()?.length) {
          <button type="button" class="button primary" [appBusy]="busy() === 'create'" [disabled]="!chosen().length" (click)="create()"><app-icon name="check" />Crea {{ chosen().length }} workspace</button>
        }
      </div>
    }
  `,
  styles: `
    :host { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; max-height: 88vh; }
    header:not(.dialog-head) { padding: 24px 24px 0; text-align: center; }
    header:not(.dialog-head) h1 { margin-bottom: 6px; font-size: 19px; }
    header:not(.dialog-head) p { max-width: 460px; margin: 0 auto; color: var(--muted); }
    .content { display: flex; flex-direction: column; gap: 10px; min-height: 0; padding: 18px 20px; }
    form { display: flex; flex: none; gap: 8px; }
    form .field { flex: 1; min-width: 0; }
    #setup-message { color: var(--muted); }
    #setup-message:empty { display: none; }
    #setup-message.error { color: var(--bad); }
    .above { max-width: 100%; height: auto; min-height: 32px; white-space: normal; overflow-wrap: anywhere; text-align: left; }
    ul { min-height: 0; margin: 1px; overflow-y: auto; }
    li { display: flex; align-items: center; gap: 12px; min-height: 64px; padding: 9px 14px; }
    li + li { border-top: 1px solid var(--line2); }
    li.off app-workspace-mark { opacity: .55; }
    .what { display: grid; flex: 1; gap: 3px; min-width: 0; }
    .what .field { width: 100%; max-width: 300px; height: 28px; padding: 0 8px; border-color: var(--line); border-radius: var(--radius-small); background: var(--panel2); font-weight: 600; }
    .what .field:not(:disabled):is(:hover, :focus-visible) { border-color: var(--edge); background: var(--panel); }
    .note { flex: 0 1 auto; max-width: 45%; }
    .note span { overflow: hidden; text-overflow: ellipsis; }
    .path { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  `,
})
export class WorkspaceSetup {
  protected readonly dialog = inject(DialogRef, { optional: true });
  private readonly api = inject(Api);
  private readonly store = inject(Store);

  protected readonly proposals = signal<readonly Proposal[] | null>(null);
  protected readonly busy = signal<'search' | 'create' | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly searched = signal('');
  protected readonly parent = computed(() => parentOf(this.searched()));
  protected readonly empty = computed(() => this.proposals()?.length === 0);
  protected readonly colors = computed(() => assignColors(this.store.colors(), [...this.store.workspaces(), ...(this.proposals() ?? []).map((p) => p.look)].map((w) => w.id)));
  protected readonly chosen = computed(() => this.proposals()?.filter((p) => p.chosen) ?? []);

  constructor() {
    const folder = this.api.folder();
    if (folder === null) return;
    this.api.folder.set(null);
    void this.search(folder);
  }

  protected async search(text: string): Promise<void> {
    const folder = text.trim().replace(/([^\\/:])[\\/]+$/, '$1');
    this.searched.set(folder);
    this.proposals.set(null);
    if (!isAbsolutePath(folder)) { this.error.set('Scrivi il percorso completo della cartella, senza abbreviazioni come ~.'); return; }
    await this.working('search', async () => {
      const found = await this.api.propose(folder);
      this.proposals.set(found.map((ws) => {
        const existing = this.store.workspaces().find((w) => w.roots.some((root) => ws.roots.includes(root)));
        const known = existing?.name ?? null;
        const itself = comparable(ws.roots[0]!) === comparable(folder);
        // Insieme alle sue sottocartelle la cartella ripeterebbe gli stessi repository: la sceglie l'utente.
        return { ws, look: existing ?? ws, name: ws.name, chosen: known === null && (!itself || found.length === 1), known, itself };
      }));
    });
  }

  protected change(item: Proposal, change: Partial<Proposal>): void {
    this.proposals.update((list) => list?.map((p) => (p.ws.id === item.ws.id ? { ...p, ...change } : p)) ?? null);
  }

  protected async create(): Promise<void> {
    const created = this.chosen().map((p) => ({ ...p.ws, name: p.name.trim() || p.ws.name }));
    await this.working('create', async () => {
      await this.store.updateWorkspaces((fresh) => [...fresh, ...created]);
      this.store.selectWorkspace(created[0]!.id);
      this.dialog?.close();
    });
  }

  private async working(what: 'search' | 'create', work: () => Promise<void>): Promise<void> {
    this.error.set(null);
    this.busy.set(what);
    try { await work(); } catch (error) { this.error.set(error instanceof Error ? error.message : String(error)); } finally { this.busy.set(null); }
  }

}
