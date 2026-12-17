import { Dialog } from '@angular/cdk/dialog';
import { Component, computed, effect, inject, untracked, viewChild } from '@angular/core';
import { Api } from '../core/api';
import { PageVersion } from '../core/page-version';
import { Ops } from '../core/ops';
import { Runs } from '../core/runs';
import { Store } from '../core/store';
import { Overview } from '../overview/overview';
import { MissingTab } from '../repo/missing-tab';
import { RepoTab } from '../repo/repo-tab';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { RepoSearch } from './repo-search';
import { RepoTabs } from './repo-tabs';
import { readShortcut, type Shortcut } from './shortcuts';
import { Sidebar } from './sidebar';
import { StatusBar } from './status-bar';
import { SETTINGS_DIALOG, WorkspaceSettings } from './workspace-settings';
import { SETUP_DIALOG, WorkspaceSetup } from './workspace-setup';
import { WorkspaceTabs } from './workspace-tabs';

/** Qualcuno sta scrivendo, o ha scritto qualcosa che ricaricando si perderebbe. La ricerca non conta: il suo testo è salvato. */
function isWriting(): boolean {
  const texts = [...document.querySelectorAll<HTMLInputElement>('textarea, input:not([type=checkbox], [type=radio])')];
  return texts.some((field) => field === document.activeElement || (field.type !== 'search' && field.value !== ''));
}

@Component({
  selector: 'app-root',
  imports: [Busy, Empty, Hint, Icon, MissingTab, Overview, RepoSearch, RepoTab, RepoTabs, Sidebar, StatusBar, WorkspaceSetup, WorkspaceTabs],
  template: `
    @if (api.expired()) {
      <main class="message">
        <span class="logo large"><app-icon name="branch" /></span>
        <section class="card notice">
          <app-empty icon="lock" [level]="1" heading="La sessione non è più valida"><p>Riapri GitWorkspaces dalla sua icona. Questa finestra si può chiudere.</p></app-empty>
        </section>
      </main>
    } @else if (store.failure(); as why) {
      <main class="message">
        <span class="logo large"><app-icon name="branch" /></span>
        <section class="card notice">
          <app-empty icon="offline" [level]="1" heading="GitWorkspaces non si è avviato">
            <p>{{ why }}</p>
            <button type="button" class="button primary" (click)="store.start()"><app-icon name="reload" />Riprova</button>
          </app-empty>
        </section>
      </main>
    } @else if (!store.ready()) {
      <main class="message"><span class="logo large"><app-icon name="branch" /></span><p class="muted" role="status">Caricamento…</p></main>
    } @else if (!store.active()) {
      <main class="message"><span class="logo large"><app-icon name="branch" /></span><section class="card setup"><app-workspace-setup /></section></main>
    } @else {
      <header class="top">
        <span class="logo"><app-icon name="branch" /></span>
        <app-workspace-tabs />
        <app-repo-search [list]="sidebar()" />
        <button type="button" class="button bare" aria-label="Aggiorna: rileggi lo stato di tutti i repository" [appHint]="store.refreshing() ? 'Lettura in corso' : 'Rileggi lo stato di tutti i repository'"
          [appBusy]="store.refreshing()" (click)="store.refresh()"><app-icon name="reload" /></button>
        <button type="button" class="button bare" aria-label="Impostazioni del workspace" appHint="Impostazioni del workspace" (click)="settings()"><app-icon name="settings" /></button>
      </header>
      <div id="workspace-panel" role="tabpanel" [attr.aria-labelledby]="'ws-' + store.active()!.id">
        @if (store.sidebar()) { <app-sidebar /> }
        <main>
          <app-repo-tabs />
          <section id="tab-panel" role="tabpanel" tabindex="0" [attr.aria-labelledby]="'tab-' + store.activeTab()">
            @if (store.activeTab() === 'overview') { <app-overview /> }
            @else if (missing(); as repo) { <app-missing-tab [repo]="repo" /> }
            @else if (openRepo(); as id) { <app-repo-tab [repo]="id" /> }
            @else { <app-empty class="reading" icon="wait" heading="Lettura dei repository"><p>Con molti repository ci vuole qualche secondo.</p></app-empty> }
          </section>
        </main>
      </div>
    }
    <div role="status">
      @if (store.offline() && !api.expired()) {
        <p class="strip"><app-icon name="offline" /><span>@if (store.unreachable()) { <strong>Server non raggiungibile: riapri GitWorkspaces dalla sua icona.</strong> Questa finestra si ricollega da sola. } @else { <strong>Server non raggiungibile, nuovo tentativo tra poco.</strong> } Ciò che vedi è l’ultimo stato letto.</span></p>
      }
      @if (version.outdated()) {
        <p class="strip news"><app-icon name="reload" /><span><strong>GitWorkspaces è stato aggiornato.</strong> Questa finestra mostra ancora la versione di prima.</span> <button type="button" class="button" (click)="version.reload()">Ricarica</button></p>
      }
    </div>
    @if (store.notice(); as text) {
      <p class="strip" role="alert"><app-icon name="warn" /><span>{{ text }}</span> <button type="button" class="button quiet" (click)="store.notice.set(null)">Chiudi</button></p>
    }
    @if (store.active() && !api.expired() && !store.failure()) { <app-status-bar /> }
  `,
  styles: `
    :host { display: flex; flex-direction: column; height: 100vh; }
    .top { display: flex; flex: none; align-items: center; gap: 6px; height: 48px; padding: 0 12px; border-bottom: 1px solid var(--line); background: var(--chrome); }
    .top .logo { margin-right: 8px; }
    app-repo-search { flex: 0 1 270px; min-width: 190px; margin-left: 8px; }
    #workspace-panel { display: flex; flex: 1; min-height: 0; }
    #workspace-panel main { display: flex; flex: 1; flex-direction: column; min-width: 0; }
    #tab-panel { flex: 1; min-height: 0; overflow: auto; background: var(--bg); }
    #tab-panel:focus-visible { outline-offset: -2px; }
    .message { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; gap: 22px; min-height: 0; padding: 24px; }
    .notice { width: 440px; max-width: 100%; overflow-wrap: anywhere; }
    .notice .button { margin-top: 12px; }
    .setup { display: flex; width: 660px; max-width: 100%; min-height: 0; }
    .reading { min-height: 100%; background: var(--panel); }
    .strip { min-height: 40px; border-width: 1px 0 0; font-size: inherit; }
  `,
  host: { '(document:keydown)': 'key($event)', '(window:hashchange)': 'reopened()' },
})
export class Shell {
  protected readonly api = inject(Api);
  protected readonly store = inject(Store);
  protected readonly version = inject(PageVersion);
  private readonly runs = inject(Runs);
  private readonly ops = inject(Ops);
  private readonly dialog = inject(Dialog);
  protected readonly sidebar = viewChild(Sidebar);
  private readonly search = viewChild(RepoSearch);
  protected readonly missing = computed(() => this.store.missing(this.store.activeTab()));
  protected readonly openRepo = computed(() => this.store.repos().find((r) => r.id === this.store.activeTab())?.id);

  constructor() {
    void this.store.start();
    // Avviato con una cartella: senza workspace la usa la prima schermata, altrimenti il dialogo.
    effect(() => {
      if (this.store.active() && this.api.folder() !== null) untracked(() => this.dialog.open(WorkspaceSetup, SETUP_DIALOG));
    });
    // Un'azione di gruppo conta finché qualcuno non ne ha visto l'esito: ricaricando si perderebbe.
    effect(() => {
      const build = this.store.build();
      if (build !== null) untracked(() => this.version.compare(build, this.dialog.openDialogs.length > 0 || this.runs.mine().length > 0 || this.ops.list().length > 0 || isWriting()));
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
      case 'search': this.search()?.focus();
    }
  }

  protected settings(): void {
    this.dialog.open(WorkspaceSettings, SETTINGS_DIALOG);
  }
}
