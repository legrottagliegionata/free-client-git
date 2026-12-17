const MAC = /Mac/.test(navigator.platform);

/** Scorciatoie come si leggono sulla tastiera in uso. */
export const KEYS = {
  search: MAC ? '⌘T' : 'Ctrl T',
};
