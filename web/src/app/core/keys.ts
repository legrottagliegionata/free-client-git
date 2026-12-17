const MAC = /Mac/.test(navigator.platform);
const main = (key: string) => (MAC ? `⌘${key}` : `Ctrl ${key}`);
const alt = (key: string) => (MAC ? `⌥${key}` : `Alt ${key}`);

/** Scorciatoie come si leggono sulla tastiera in uso. */
export const KEYS = { search: main('T') };

/**
 * Tutte le scorciatoie, con le alternative per quando il browser si tiene la prima: l'elenco che si mostra all'utente.
 * A riconoscerle è shell/shortcuts.ts.
 */
export const SHORTCUTS: readonly { what: string; keys: readonly string[] }[] = [
  { what: 'Cerca un repository o un branch', keys: [KEYS.search] },
  { what: 'Chiudi la tab aperta', keys: [main('W'), alt('W')] },
  { what: 'Tab precedente o successiva', keys: [alt('← →')] },
  { what: 'Sposta la tab aperta', keys: [MAC ? '⌥⇧← →' : 'Alt Maiusc ← →'] },
  { what: 'Passa a un workspace', keys: [main('1…9'), alt('1…9')] },
  { what: 'Riga precedente o successiva di un elenco', keys: ['↑ ↓'] },
  { what: 'Prima o ultima riga di un elenco', keys: ['Inizio', 'Fine'] },
  { what: 'Scorri il grafo di una pagina', keys: ['Pag ↑', 'Pag ↓'] },
  { what: 'Dal grafo ai file del commit', keys: ['Invio'] },
  { what: 'Metti o togli dallo stage i file scelti', keys: ['Spazio'] },
  { what: 'Scegli più file', keys: [MAC ? '⇧↑ ⇧↓' : 'Maiusc ↑ ↓', main('A')] },
  { what: 'Fai il commit', keys: [main('Invio')] },
  { what: 'Sposta il separatore tra due riquadri', keys: ['← →', '↑ ↓'] },
  { what: 'Chiudi una finestra o un suggerimento', keys: ['Esc'] },
];
