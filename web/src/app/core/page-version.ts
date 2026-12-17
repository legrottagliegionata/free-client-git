import { Service, signal } from '@angular/core';

const RELOADED_KEY = 'gitworkspaces-reloaded';

/** Dopo un aggiornamento una finestra rimasta aperta ha ancora l'interfaccia di prima: si ricarica, o dice di farlo. */
@Service()
export class PageVersion {
  /** La pagina è di un'altra build e non si è ricaricata da sola. */
  readonly outdated = signal(false);

  /** build: quella del server a cui ci si è collegati; busy: ricaricando adesso l'utente perderebbe qualcosa. */
  compare(build: string, busy: boolean): void {
    // La scrive il server nella pagina che consegna.
    const mine = document.querySelector<HTMLMetaElement>('meta[name=gitworkspaces-build]')?.content;
    if (!mine || mine === build) { this.outdated.set(false); return; }
    // Una volta sola per build: se ricaricare non basta, riprovarci non finirebbe mai.
    if (busy || sessionStorage.getItem(RELOADED_KEY) === build) { this.outdated.set(true); return; }
    sessionStorage.setItem(RELOADED_KEY, build);
    this.reload();
  }

  reload(): void { location.reload(); }
}
