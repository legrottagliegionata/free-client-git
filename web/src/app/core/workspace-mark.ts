/** Quanti sfondi --ws-N ci sono in styles.css. */
export const COLORS = 8;

/**
 * Colore di ogni workspace: chi ne ha già uno lo tiene, gli altri prendono, nell'ordine dell'elenco, il primo libero.
 * Finiti quelli liberi si riusa il meno usato.
 */
export function assignColors(before: ReadonlyMap<string, number>, ids: readonly string[]): Map<string, number> {
  const colors = new Map(ids.flatMap((id) => { const color = before.get(id); return color === undefined ? [] : [[id, color] as const]; }));
  const uses = Array.from({ length: COLORS }, (_, color) => [...colors.values()].filter((used) => used === color).length);
  for (const id of ids) {
    if (colors.has(id)) continue;
    const color = uses.indexOf(Math.min(...uses));
    colors.set(id, color);
    uses[color]!++;
  }
  return colors;
}

/** Sigla di due caratteri: le iniziali delle prime due parole, oppure l'inizio dell'unica. */
export function initialsOf(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) => [...word]);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : words[0]?.slice(0, 2) ?? [...name.trim()].slice(0, 1);
  return letters.join('').toUpperCase();
}
