import { Component, computed, effect, inject, input, untracked } from '@angular/core';
import type { RepoInfo } from '../../../../shared/api';
import { Drafts } from '../core/drafts';
import { Store } from '../core/store';
import { Copy } from '../ui/copy';
import { Empty } from '../ui/empty';
import { Icon } from '../ui/icon';

/** Al posto della tab di un repository la cui cartella è stata cancellata mentre era aperta: che cosa è successo, e che cosa vi si stava scrivendo. */
@Component({
  selector: 'app-missing-tab',
  imports: [Copy, Empty, Icon],
  template: `
    <app-empty icon="warn" heading="La cartella non esiste più" [level]="1">
      <p>{{ repo().name }} era in</p>
      <p class="path">{{ repo().path }}</p>
      <p>È stata cancellata o spostata, oppure non è più un repository. Se torna, la tab si riapre da sola.</p>
      @if (draft(); as text) {
        <div class="draft">
          <p><app-icon name="edit" />Qui c’è un messaggio di commit non ancora usato. Resta salvato anche chiudendo la tab: se la cartella torna, lo ritrovi.<app-copy [text]="text" label="Copia il messaggio" /></p>
          <pre tabindex="0" aria-label="Messaggio non ancora usato">{{ text }}</pre>
        </div>
      }
      <button type="button" class="button primary" (click)="store.closeTab(repo().id)"><app-icon name="x" />Chiudi la tab</button>
    </app-empty>
  `,
  styles: `
    :host { display: grid; height: 100%; overflow: auto; background: var(--panel); }
    p { max-width: 560px; }
    .path { color: var(--text); font: 12px/18px var(--mono); overflow-wrap: anywhere; }
    .draft { display: grid; gap: 8px; width: min(560px, 100%); margin-top: 14px; text-align: left; text-wrap: wrap; }
    .draft p { display: flex; gap: 8px; }
    .draft app-icon { flex: none; margin-top: 2px; }
    pre { max-height: 220px; margin: 0; overflow: auto; padding: 10px 12px; border-radius: var(--radius); background: var(--panel2); box-shadow: 0 0 0 1px var(--line); color: var(--text); font: 13px/19px var(--font); overflow-wrap: anywhere; white-space: pre-wrap; }
    .button { margin-top: 14px; }
  `,
})
export class MissingTab {
  readonly repo = input.required<RepoInfo>();
  protected readonly store = inject(Store);
  private readonly drafts = inject(Drafts);
  /** Anche quello di una correzione lasciata a metà. */
  protected readonly draft = computed(() => { const { text, amend } = this.drafts.of(this.repo().id); return amend?.on ? amend.text : text.trim() ? text : amend?.text ?? ''; });

  constructor() { effect(() => { this.repo(); untracked(() => void this.drafts.refresh()); }); }
}
