import type { LogRow } from './commit-log';

export const ROW = 32;
/** Distanza tra le corsie, e dal bordo alla prima, quando c'è posto. */
const STEP = 18;
const EDGE = 22;
const LEAST = 7;

/**
 * Come le corsie stanno nella colonna. visible: quante si disegnano; le altre non hanno linee, e i loro punti stanno tutti su edge,
 * dove non passa nessuna linea: unirli farebbe sembrare parenti commit che non lo sono.
 */
export interface Spread { width: number; step: number; visible: number; edge: number; dot: number }

/** Posto a destra di edge per il numero delle corsie che non si vedono. */
const CROWD = 30;

export function spreadOf(lanes: number, most: number): Spread {
  const dot = (step: number) => Math.min(5.5, Math.max(4, step * 0.6));
  const step = lanes < 2 ? STEP : Math.min(STEP, Math.floor((most - 2 * EDGE) / (lanes - 1)));
  if (step >= LEAST) {
    const edge = EDGE + (lanes - 1) * step;
    return { width: Math.min(most, Math.max(64, edge + EDGE)), step, visible: lanes, edge, dot: dot(step) };
  }
  // Tra l'ultima corsia disegnata e i punti senza corsia resta il posto di una, perché non si tocchino.
  const visible = Math.max(1, Math.floor((most - EDGE - CROWD) / LEAST) - 1);
  return { width: most, step: LEAST, visible, edge: EDGE + (visible + 1) * LEAST, dot: dot(LEAST) };
}

/** Quante corsie di una riga non si vedono. */
export function hiddenLanes({ lane }: LogRow, visible: number): number {
  const hidden = new Set([lane.col, ...lane.top.map((e) => e.from), ...lane.bottom.map((e) => e.to)].filter((at) => at >= visible));
  return hidden.size;
}

export interface Line { color: number; d: string }
export interface Dot { sha: string; x: number; y: number; color: number; merge: boolean; head: boolean }

/**
 * Linee e punti delle righe da first a last. Un arco va dal centro di una riga a quello della riga sotto, quindi unisce la
 * metà bassa dell'una e la metà alta dell'altra. Le linee dello stesso colore sono un tracciato solo. Un arco con un
 * estremo che non ha posto non si disegna.
 */
export function drawGraph(rows: readonly LogRow[], first: number, last: number, { step, visible, edge }: Spread, head: string | null): { lines: Line[]; dots: Dot[] } {
  const x = (lane: number) => (lane < visible ? EDGE + lane * step : edge);
  const y = (row: number) => (row - first) * ROW + ROW / 2;
  const paths = new Map<number, string>();
  const add = (color: number, d: string) => paths.set(color, (paths.get(color) ?? '') + d);
  for (let n = Math.max(0, first - 1); n < Math.min(last, rows.length); n++) {
    const below = rows[n + 1]?.lane.top;
    for (const arc of rows[n]!.lane.bottom) {
      const to = below?.find((e) => e.from === arc.to)?.to ?? arc.to;
      if (arc.from >= visible || to >= visible) continue;
      const [from, down] = [x(arc.from), y(n)];
      const end = x(to);
      add(arc.color, from === end ? `M${from} ${down}v${ROW}` : `M${from} ${down}C${from} ${down + 20} ${end} ${down + 14} ${end} ${down + ROW}`);
    }
  }
  const dots = rows.slice(first, last).map(({ commit, lane }, n) => ({ sha: commit.sha, x: x(lane.col), y: y(first + n), color: lane.color, merge: lane.merge, head: commit.sha === head }));
  return { lines: [...paths].sort(([a], [b]) => a - b).map(([color, d]) => ({ color, d })), dots };
}
