import { Component, inject, input, viewChild } from '@angular/core';
import { KEYS } from '../core/keys';
import { Store } from '../core/store';
import { SearchField } from '../ui/search-field';
import type { Sidebar } from './sidebar';

/** Ricerca dei repository: sta nella barra in alto e restringe l'elenco laterale, che si apre se era chiuso. */
@Component({
  selector: 'app-repo-search',
  imports: [SearchField],
  template: `
    <app-search-field label="Cerca un repository per nome, cartella o branch" placeholder="Cerca repository o branch" [shortcut]="keys.search"
      [value]="store.query()" (valueChange)="search($event)" (click)="showList()" (keydown)="key($event)" />
  `,
  styles: `:host { display: block; }`,
})
export class RepoSearch {
  protected readonly store = inject(Store);
  protected readonly keys = KEYS;
  readonly list = input<Sidebar>();
  private readonly field = viewChild.required(SearchField);

  /** Subito: ciò che si scrive dopo la scorciatoia deve finire nella ricerca. */
  focus(): void {
    this.field().select();
    this.showList();
  }

  protected showList(): void { if (!this.store.sidebar()) this.store.setSidebar(true); }

  protected search(text: string): void {
    this.store.setQuery(text);
    this.showList();
  }

  protected key(event: KeyboardEvent): void {
    if (!(event.target as HTMLElement).matches('input')) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); this.list()?.focusFirst(); }
    if (event.key === 'Escape') this.store.setQuery('');
    if (event.key === 'Enter') this.list()?.openFirst();
  }
}
