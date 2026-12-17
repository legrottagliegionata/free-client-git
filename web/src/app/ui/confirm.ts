import { Dialog, DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { PhaseGuard } from './phase-guard';

export interface Question { heading: string; text: string; action: string; /** Di che cosa si tratta, una voce per riga. */ items?: readonly string[] }

/** Domanda con una sola risposta affermativa. */
@Component({
  selector: 'app-confirm',
  template: `
    <div class="dialog-head"><h1 id="confirm-title">{{ question.heading }}</h1></div>
    <div class="content">
      <p>{{ question.text }}</p>
      @if (question.items?.length) { <ul>@for (item of question.items; track $index) { <li>{{ item }}</li> }</ul> }
    </div>
    <div class="dialog-foot">
      <button type="button" class="button" (click)="dialog.close(false)">Annulla</button>
      <button type="button" class="button primary" (click)="dialog.close(true)">{{ question.action }}</button>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    .content { min-height: 0; overflow-y: auto; padding: 16px 20px 18px; }
    p { color: var(--muted); }
    ul { margin-top: 12px; border-radius: var(--radius); background: var(--panel2); box-shadow: 0 0 0 1px var(--line); }
    li { padding: 6px 12px; overflow-wrap: anywhere; }
    li + li { border-top: 1px solid var(--line2); }
  `,
})
export class Confirm {
  protected readonly question = inject<Question>(DIALOG_DATA);
  protected readonly dialog = inject<DialogRef<boolean>>(DialogRef);
  constructor() { new PhaseGuard(() => null); }
}

export async function ask(dialog: Dialog, question: Question): Promise<boolean> {
  const opened = dialog.open<boolean>(Confirm, { data: question, panelClass: 'dialog', backdropClass: 'shade', width: '420px', maxWidth: '94vw', ariaLabelledBy: 'confirm-title' });
  return await firstValueFrom(opened.closed) ?? false;
}
