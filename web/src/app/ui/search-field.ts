import { Component, ElementRef, input, model, viewChild } from '@angular/core';
import { Hint } from './hint';
import { Icon } from './icon';

/** Campo di ricerca o di filtro. Il contenitore ne decide la larghezza. */
@Component({
  selector: 'app-search-field',
  imports: [Hint, Icon],
  template: `
    <app-icon name="search" />
    <input type="search" autocomplete="off" spellcheck="false" [placeholder]="placeholder()" [attr.aria-label]="label()" [value]="value()"
      [attr.role]="list() ? 'combobox' : null" [attr.aria-controls]="list()" [attr.aria-expanded]="list() ? true : null" [attr.aria-activedescendant]="option()"
      #field (input)="value.set(field.value)">
    @if (value()) {
      <button type="button" class="button bare small" aria-label="Svuota la ricerca" appHint="Svuota la ricerca" (click)="clear()"><app-icon class="small" name="x" /></button>
    } @else if (shortcut()) { <kbd aria-hidden="true">{{ shortcut() }}</kbd> }
  `,
  styles: `
    :host { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 8px 0 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); color: var(--faint); cursor: text; }
    :host(:hover) { border-color: var(--accent-line); }
    :host(:focus-within) { border-color: var(--accent); outline: 2px solid var(--accent); outline-offset: 0; }
    input { flex: 1; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: none; color: var(--text); appearance: none; }
    input::placeholder { color: var(--faint); opacity: 1; }
    input::-webkit-search-cancel-button { display: none; }
    .button { margin-right: -4px; }
  `,
  host: { '(click)': 'focus()' },
})
export class SearchField {
  readonly label = input.required<string>();
  readonly placeholder = input('');
  /** Scorciatoia da mostrare finché il campo è vuoto. */
  readonly shortcut = input<string>();
  readonly value = model('');
  /** Id dell'elenco che il campo restringe e della sua voce attuale, quando le frecce la spostano senza lasciare il campo. */
  readonly list = input<string | null>(null);
  readonly option = input<string | null>(null);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');

  focus(): void { this.field().nativeElement.focus(); }
  select(): void { this.focus(); this.field().nativeElement.select(); }
  protected clear(): void { this.value.set(''); this.focus(); }
}
