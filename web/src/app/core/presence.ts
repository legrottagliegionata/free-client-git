import type { Api } from './api';

// I browser rallentano i timer delle finestre nascoste a circa uno al minuto: non serve di più.
const ALIVE_MS = 60_000;

/** Dice al server che questa finestra è aperta, anche quando è nascosta, e lo saluta quando si chiude: serve a sapere quando può spegnersi. */
export function keepPresence(api: Pick<Api, 'presence' | 'expired'>, signal: AbortSignal): void {
  const name = crypto.randomUUID();
  // Se il server non risponde lo dice già l'avviso di connessione.
  const say = (open: boolean) => { if (!api.expired()) api.presence(name, open).catch(() => {}); };
  say(true);
  const timer = setInterval(() => say(true), ALIVE_MS);
  signal.addEventListener('abort', () => clearInterval(timer));
  window.addEventListener('pagehide', () => say(false), { signal });
  // La pagina può tornare dalla memoria del browser senza ricaricarsi.
  window.addEventListener('pageshow', (event) => { if (event.persisted) say(true); }, { signal });
}
