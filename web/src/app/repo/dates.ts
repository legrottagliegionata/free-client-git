const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Entro queste ore si dice quante ne sono passate, anche se nel frattempo è cambiato il giorno. */
const RECENT = 6 * HOUR;
const DAY = new Intl.DateTimeFormat('it', { day: 'numeric', month: 'short' });
const YEAR = new Intl.DateTimeFormat('it', { day: 'numeric', month: 'short', year: 'numeric' });
const EXACT = new Intl.DateTimeFormat('it', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Data di un commit, in secondi, come si legge nel grafo: "ora", "12 min", "3 h", "ieri", "15 dic", "15 dic 2024". */
export function shortDate(seconds: number, now: number): string {
  const at = seconds * 1000;
  const elapsed = now - at;
  if (elapsed >= 0 && elapsed < MINUTE) return 'ora';
  if (elapsed >= 0 && elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min`;
  const [day, today] = [new Date(at), new Date(now)];
  if (elapsed >= 0 && (elapsed < RECENT || day.toDateString() === today.toDateString())) return `${Math.floor(elapsed / HOUR)} h`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (day.toDateString() === yesterday.toDateString()) return 'ieri';
  return (day.getFullYear() === today.getFullYear() ? DAY : YEAR).format(day);
}

export const exactDate = (seconds: number): string => EXACT.format(new Date(seconds * 1000));
