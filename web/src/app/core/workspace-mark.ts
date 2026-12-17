const COLORS = 8;

/** Colore stabile di un workspace, ricavato dal suo identificativo: uno degli sfondi --ws-N. */
export function colorOf(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % COLORS;
}

/** Sigla di due caratteri: le iniziali delle prime due parole, oppure l'inizio dell'unica. */
export function initialsOf(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((word) => [...word]);
  const letters = words.length > 1 ? [words[0]![0], words[1]![0]] : words[0]?.slice(0, 2) ?? [...name.trim()].slice(0, 1);
  return letters.join('').toUpperCase();
}
