import { DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, signal } from '@angular/core';
import type { Workspace } from '../../../../shared/api';
import { Api } from '../core/api';
import { Store } from '../core/store';
import { isAbsolutePath } from '../core/workspace-edit';

interface Proposal { ws: Workspace; name: string; chosen: boolean; known: string | null }

/** Propone un workspace per ogni sottocartella con almeno due repository. È la prima schermata, e il dialogo del pulsante +. */
@Component({
  selector: 'app-workspace-setup',
  template: `
    <h1>{{ dialog ? 'Aggiungi workspace' : 'Benvenuto in GitWorkspaces' }}</h1>
    <p>Indica la cartella che contiene i tuoi progetti: GitWorkspaces propone un workspace per ogni sottocartella con almeno due repository.</p>
    <form (submit)="search($event, folder.value)">
      <input class="field" name="folder" aria-label="Cartella dei progetti" placeholder="/Users/nome/progetti" autocomplete="off" spellcheck="false"
        [attr.aria-invalid]="error() ? true : null" aria-describedby="setup-message" #folder>
      <button type="submit" class="button" [class.primary]="!proposals()?.length" [disabled]="busy()">Cerca</button>
    </form>
    <p id="setup-message" role="status" [class.error]="error()">{{ error() ?? (busy() ? 'Ricerca dei repository…' : empty() ? 'Nessuna sottocartella con almeno due repository.' : '') }}</p>
    @if (proposals(); as list) {
      <ul>
        @for (item of list; track item.ws.id) {
          <li>
            <input type="checkbox" [checked]="item.chosen" [disabled]="item.known !== null" [attr.aria-label]="'Crea ' + item.ws.name" (change)="change(item, { chosen: !item.chosen })">
            <input class="field" name="name" [value]="item.name" [disabled]="!item.chosen" [attr.aria-label]="'Nome del workspace per ' + item.ws.roots[0]" #name (input)="change(item, { name: name.value })">
            <span class="path">{{ item.ws.roots[0] }} @if (item.known !== null) { <em>già nel workspace {{ item.known }}</em> }</span>
          </li>
        }
      </ul>
    }
    <div class="actions">
      @if (dialog) { <button type="button" class="button" (click)="dialog.close()">Annulla</button> }
      @if (proposals()?.length) {
        <button type="button" class="button primary" [disabled]="!chosen().length || busy()" (click)="create()">Crea {{ chosen().length }} workspace</button>
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; gap: 12px; width: 100%; max-width: 640px; max-height: 88vh; padding: 20px 22px; }
    h1 { font-size: 18px; font-weight: 650; }
    form { display: flex; gap: 8px; }
    form .field { flex: 1; min-width: 0; }
    #setup-message { min-height: 18px; color: var(--muted); }
    #setup-message.error { color: var(--bad); }
    ul { flex: 1; min-height: 0; overflow-y: auto; border-top: 1px solid var(--line); }
    li { display: flex; align-items: center; gap: 10px; padding: 7px 2px; border-bottom: 1px solid var(--line); }
    li .field { width: 180px; }
    .path { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 12px; color: var(--muted); }
    .actions { display: flex; justify-content: flex-end; gap: 8px; }
  `,
})
export class WorkspaceSetup {
  protected readonly dialog = inject(DialogRef, { optional: true });
  private readonly api = inject(Api);
  private readonly store = inject(Store);

  protected readonly proposals = signal<readonly Proposal[] | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly empty = computed(() => this.proposals()?.length === 0);
  protected readonly chosen = computed(() => this.proposals()?.filter((p) => p.chosen) ?? []);

  protected async search(event: Event, text: string): Promise<void> {
    event.preventDefault();
    const folder = text.trim();
    this.proposals.set(null);
    if (!isAbsolutePath(folder)) { this.error.set('Scrivi il percorso completo della cartella, senza abbreviazioni come ~.'); return; }
    await this.working(async () => {
      const found = await this.api.propose(folder);
      this.proposals.set(found.map((ws) => {
        const known = this.store.workspaces().find((w) => w.roots.some((root) => ws.roots.includes(root)))?.name ?? null;
        return { ws, name: ws.name, chosen: known === null, known };
      }));
    });
  }

  protected change(item: Proposal, change: Partial<Proposal>): void {
    this.proposals.update((list) => list?.map((p) => (p.ws.id === item.ws.id ? { ...p, ...change } : p)) ?? null);
  }

  protected async create(): Promise<void> {
    const created = this.chosen().map((p) => ({ ...p.ws, name: p.name.trim() || p.ws.name }));
    await this.working(async () => {
      await this.store.updateWorkspaces((fresh) => [...fresh, ...created]);
      this.store.selectWorkspace(created[0]!.id);
      this.dialog?.close();
    });
  }

  private async working(work: () => Promise<void>): Promise<void> {
    this.error.set(null);
    this.busy.set(true);
    try { await work(); } catch (error) { this.error.set(error instanceof Error ? error.message : String(error)); } finally { this.busy.set(false); }
  }

}
