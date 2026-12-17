import { Dialog, DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

export interface Question { heading: string; text: string; action: string }

/** Domanda con una sola risposta affermativa. */
@Component({
  selector: 'app-confirm',
  template: `
    <div class="dialog-head"><h1 id="confirm-title">{{ question.heading }}</h1></div>
    <p>{{ question.text }}</p>
    <div class="dialog-foot">
      <button type="button" class="button" (click)="dialog.close(false)">Annulla</button>
      <button type="button" class="button primary" (click)="dialog.close(true)">{{ question.action }}</button>
    </div>
  `,
  styles: `p { padding: 16px 20px 18px; color: var(--muted); }`,
})
export class Confirm {
  protected readonly question = inject<Question>(DIALOG_DATA);
  protected readonly dialog = inject<DialogRef<boolean>>(DialogRef);
}

export async function ask(dialog: Dialog, question: Question): Promise<boolean> {
  const opened = dialog.open<boolean>(Confirm, { data: question, panelClass: 'dialog', backdropClass: 'shade', width: '420px', maxWidth: '94vw', ariaLabelledBy: 'confirm-title' });
  return await firstValueFrom(opened.closed) ?? false;
}
