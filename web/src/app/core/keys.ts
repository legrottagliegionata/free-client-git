const MAC = /Mac/.test(navigator.platform);

/** Scorciatoie come si leggono sulla tastiera in uso. */
export const KEYS = {
  search: MAC ? '⌘T' : 'Ctrl T',
  close: MAC ? '⌘W' : 'Ctrl W',
  workspace: MAC ? '⌘1…9' : 'Ctrl 1…9',
  step: MAC ? '⌥← →' : 'Alt ← →',
};
