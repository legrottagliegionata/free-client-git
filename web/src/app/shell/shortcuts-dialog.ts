import { DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';
import { SHORTCUTS } from '../core/keys';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';

export const SHORTCUTS_DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '460px', maxWidth: '94vw', ariaLabelledBy: 'shortcuts-title', autoFocus: 'first-heading' } as const;

/** Elenco delle scorciatoie da tastiera. */
@Component({
  selector: 'app-shortcuts-dialog',
  imports: [Hint, Icon],
  template: `
    <header class="dialog-head">
      <h1 id="shortcuts-title" class="grow">Scorciatoie da tastiera</h1>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="dialog.close()"><app-icon name="x" /></button>
    </header>
    <dl>
      @for (shortcut of shortcuts; track shortcut.what) {
        <div><dt>{{ shortcut.what }}</dt><dd>@for (key of shortcut.keys; track key) { <kbd>{{ key }}</kbd> }</dd></div>
      }
    </dl>
  `,
  styles: `
    h1:focus { outline: none; }
    dl { padding: 6px 20px 14px; }
    div { display: flex; align-items: center; justify-content: space-between; gap: 16px; min-height: 38px; }
    div + div { border-top: 1px solid var(--line2); }
    dd { display: flex; gap: 6px; }
  `,
})
export class ShortcutsDialog {
  protected readonly dialog = inject(DialogRef);
  protected readonly shortcuts = SHORTCUTS;
}
