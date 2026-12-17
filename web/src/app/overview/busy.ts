import { Directive, input } from '@angular/core';

/** Pulsante in corso: lo dice a chi usa un lettore di schermo e ignora i clic, senza perdere il fuoco come farebbe disabled. */
@Directive({
  selector: 'button[appBusy]',
  host: { '[attr.aria-busy]': 'appBusy() ? true : null', '(click)': 'guard($event)' },
})
export class Busy {
  readonly appBusy = input(false);
  protected guard(event: Event): void {
    if (this.appBusy()) event.stopImmediatePropagation();
  }
}
