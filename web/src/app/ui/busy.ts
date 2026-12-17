import { Directive, ElementRef, inject, input } from '@angular/core';

/**
 * Pulsante con un'azione in corso: la sua icona gira e nel frattempo né il clic né Invio fanno nulla. Non lo disabilita,
 * perché un pulsante disabilitato perde il fuoco. Serve un'app-icon nel pulsante: l'aspetto è in styles.css, su aria-busy.
 */
@Directive({ selector: 'button[appBusy]', host: { '[attr.aria-busy]': 'appBusy() || null' } })
export class Busy {
  readonly appBusy = input.required<boolean>();

  constructor() {
    // In cattura, così arriva prima di (click); Invio e Spazio passano di qui, e anche Invio in un campo del modulo.
    inject<ElementRef<HTMLButtonElement>>(ElementRef).nativeElement.addEventListener('click', (event) => {
      if (!this.appBusy()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, { capture: true });
  }
}
