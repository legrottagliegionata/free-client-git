/** Riga a cui porta un tasto in un elenco con una sola scelta; null se il tasto non la sposta. */
export function rowFor(event: KeyboardEvent, at: number, count: number, page: number): number | null {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || !count) return null;
  const to = { ArrowUp: at < 0 ? 0 : at - 1, ArrowDown: at + 1, Home: 0, End: count - 1, PageUp: at - page, PageDown: at + page }[event.key];
  return to === undefined ? null : Math.min(count - 1, Math.max(0, to));
}
