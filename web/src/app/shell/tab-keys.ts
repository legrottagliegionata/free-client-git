/** Frecce, Inizio e Fine spostano il fuoco tra gli elementi; Invio o Spazio li attivano, come ogni pulsante. */
export function moveFocus(event: KeyboardEvent, items: readonly HTMLElement[], keys: { back: string; forward: string }): HTMLElement | null {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return null;
  const at = items.indexOf(event.target as HTMLElement);
  const last = items.length - 1;
  const to = event.key === keys.back ? Math.max(0, at - 1) : event.key === keys.forward ? Math.min(last, at + 1)
    : event.key === 'Home' ? 0 : event.key === 'End' ? last : -1;
  const target = items[to];
  if (!target) return null;
  event.preventDefault();
  target.focus();
  return target;
}

export const HORIZONTAL = { back: 'ArrowLeft', forward: 'ArrowRight' };
export const VERTICAL = { back: 'ArrowUp', forward: 'ArrowDown' };
