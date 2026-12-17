import { Dialog } from '@angular/cdk/dialog';
import { afterNextRender, Component, computed, effect, inject, Injector, untracked, viewChild } from '@angular/core';
import { Api } from '../core/api';
import { branchText, placesOf, plural } from '../core/repos';
import { Store } from '../core/store';
import { RepoTabs } from './repo-tabs';
import { readShortcut, type Shortcut } from './shortcuts';
import { Sidebar } from './sidebar';
import { SETUP_DIALOG, WorkspaceSetup } from './workspace-setup';
import { WorkspaceTabs } from './workspace-tabs';

@Component({
  selector: 'app-root',
  imports: [RepoTabs, Sidebar, WorkspaceSetup, WorkspaceTabs],
  template: `
    @if (api.expired()) {
      <main class="message">
        <h1>La sessione non è più valida</h1>
        <p>Riapri GitWorkspaces dalla sua icona. Questa finestra si può chiudere.</p>
      </main>
    } @else if (store.failure(); as why) {
      <main class="message">
        <h1>GitWorkspaces non si è avviato</h1>
        <p>{{ why }}</p>
        <button type="button" class="button primary" (click)="store.start()">Riprova</button>
      </main>
    } @else if (!store.ready()) {
      <main class="message"><p role="status">Caricamento…</p></main>
    } @else if (!store.active()) {
      <main class="message"><app-workspace-setup /></main>
    } @else {
      <app-workspace-tabs />
      <div id="workspace-panel" role="tabpanel" [attr.aria-labelledby]="'ws-' + store.active()!.id">
        <app-repo-tabs />
        <div class="body">
          @if (store.sidebar()) { <app-sidebar /> }
          <main>
            <section id="tab-panel" role="tabpanel" tabindex="0" [attr.aria-labelledby]="'tab-' + store.activeTab()">
              <h1>{{ title().name }} @if (title().place) { <span class="muted">{{ title().place }}</span> }</h1>
              <p class="muted">{{ title().detail }}</p>
            </section>
          </main>
        </div>
      </div>
    }
    <div class="foot">
      <div class="connection" role="status">@if (store.offline() && !api.expired()) { <span>Server non raggiungibile, nuovo tentativo tra poco</span> }</div>
      @if (store.notice(); as text) {
        <p class="strip" role="alert">{{ text }} <button type="button" class="button" (click)="store.notice.set(null)">Chiudi</button></p>
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; height: 100vh; }
    .message { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 12px; min-height: 0; padding: 24px; text-align: center; }
    .message > p { max-width: 560px; overflow-wrap: anywhere; }
    .message h1 { font-size: 18px; font-weight: 650; }
    app-workspace-setup { text-align: left; }
    #workspace-panel { display: flex; flex: 1; flex-direction: column; min-height: 0; }
    .body { display: flex; flex: 1; min-height: 0; }
    main { display: flex; flex: 1; flex-direction: column; min-width: 0; }
    #tab-panel { flex: 1; min-height: 0; overflow: auto; padding: 12px 16px; }
    #tab-panel h1 { overflow-wrap: anywhere; font-size: 15px; font-weight: 650; }
    #tab-panel h1 .muted { font-weight: 400; }
    .strip { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 14px; border-top: 1px solid var(--bad); background: var(--side); color: var(--bad); overflow-wrap: anywhere; }
    .foot { position: relative; flex: none; }
    .connection { position: absolute; right: 14px; bottom: calc(100% + 14px); }
    .connection span { display: block; padding: 5px 11px; border: 1px solid var(--warn); border-radius: 7px; background: var(--bg); color: var(--warn); }
  `,
  host: { '(document:keydown)': 'key($event)', '(window:hashchange)': 'reopened()' },
})
export class Shell {
  protected readonly api = inject(Api);
  protected readonly store = inject(Store);
  private readonly dialog = inject(Dialog);
  private readonly injector = inject(Injector);
  private readonly sidebar = viewChild(Sidebar);

  // Intestazione della tab attiva: panoramica, grafo e modifiche riempiono quest'area nei passi successivi.
  protected readonly title = computed(() => {
    const repos = this.store.repos();
    const repo = repos.find((r) => r.id === this.store.activeTab());
    if (!repo) {
      const count = repos.filter((r) => r.main === null).length;
      return { name: 'Panoramica', place: '', detail: this.store.loaded() ? plural(count, 'repository', 'repository') : 'Lettura dei repository…' };
    }
    const status = this.store.status().get(repo.id);
    return {
      name: repo.name, place: placesOf(repos).get(repo.id) ?? '',
      detail: [branchText(status) ?? '…', ...(status?.upstream ? [`segue ${status.upstream}`] : [])].join(' · '),
    };
  });

  constructor() {
    void this.store.start();
    // Avviato con una cartella: senza workspace la usa la prima schermata, altrimenti il dialogo.
    effect(() => {
      if (this.store.active() && this.api.folder() !== null) untracked(() => this.dialog.open(WorkspaceSetup, SETUP_DIALOG));
    });
  }

  /** L'indirizzo con un codice nuovo, aperto in una scheda già su GitWorkspaces, cambia solo la parte dopo #: la pagina non si ricarica da sola. */
  protected reopened(): void {
    if (location.hash.includes('c=')) location.reload();
  }

  protected key(event: KeyboardEvent): void {
    const shortcut = readShortcut(event);
    if (!shortcut || !this.store.active() || this.api.expired()) return;
    // Anche quando non c'è nulla da fare: altrimenti Cmd+W chiuderebbe la finestra.
    event.preventDefault();
    if ((event.repeat && shortcut.do === 'close') || this.dialog.openDialogs.length) return;
    this.perform(shortcut);
  }

  private perform(shortcut: Shortcut): void {
    const { store } = this;
    const tab = store.activeTab();
    const tabs = store.tabs();
    switch (shortcut.do) {
      case 'close': if (tab !== 'overview') store.closeTab(tab); break;
      case 'workspace': { const ws = store.workspaces()[shortcut.index]; if (ws) store.selectWorkspace(ws.id); break; }
      case 'step': { const all = ['overview', ...tabs]; store.activate(all.at((all.indexOf(tab) + shortcut.by) % all.length)!); break; }
      case 'move': store.moveTab(tab, tabs.indexOf(tab) + shortcut.by); break;
      case 'search':
        // Subito, se si può: ciò che si scrive dopo la scorciatoia deve finire nella ricerca.
        if (this.sidebar()) { this.sidebar()!.focusSearch(); break; }
        store.setSidebar(true);
        afterNextRender({ write: () => this.sidebar()?.focusSearch() }, { injector: this.injector });
    }
  }
}
