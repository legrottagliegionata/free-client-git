export type Shortcut =
  | { do: 'close' } | { do: 'search' }
  | { do: 'workspace'; index: number }
  | { do: 'step'; by: 1 | -1 }
  | { do: 'move'; by: 1 | -1 };

function editable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'));
}

/** Si guarda il tasto fisico (event.code): con Option il carattere cambia secondo la tastiera. */
export function readShortcut(event: KeyboardEvent): Shortcut | null {
  const { code, altKey, shiftKey } = event;
  const primary = event.metaKey !== event.ctrlKey && !altKey && !shiftKey;
  const option = altKey && !event.metaKey && !event.ctrlKey;
  if (code === 'KeyW' && (primary || (option && !shiftKey))) return { do: 'close' };
  if (code === 'KeyT' && primary) return { do: 'search' };
  const digit = /^Digit([1-9])$/.exec(code);
  if (digit && primary) return { do: 'workspace', index: Number(digit[1]) - 1 };
  // Mentre si scrive, Option serve al testo: le frecce spostano di una parola e sulla tastiera italiana Option+5 è la tilde.
  if (!option || editable(event.target)) return null;
  if (digit && !shiftKey) return { do: 'workspace', index: Number(digit[1]) - 1 };
  const by = code === 'ArrowLeft' ? -1 : code === 'ArrowRight' ? 1 : null;
  return by === null ? null : { do: shiftKey ? 'move' : 'step', by };
}
