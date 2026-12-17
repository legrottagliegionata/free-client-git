import type { LogRow } from './commit-log';

export const ROW = 32;
/** Distanza tra le corsie, e dal bordo alla prima, quando c'è posto. */
const STEP = 18;
const EDGE = 22;
const LEAST = 7;

/** Come le corsie stanno nella colonna: se sono troppe si avvicinano, e oltre un certo numero quelle più a destra stanno insieme sul bordo. */
export interface Spread { width: number; step: number; last: number; dot: number }

export function spreadOf(lanes: number, most: number): Spread {
  const room = most - 2 * EDGE;
  const step = lanes < 2 ? STEP : Math.min(STEP, Math.max(LEAST, Math.floor(room / (lanes - 1))));
  const last = Math.min(lanes - 1, Math.floor(room / step));
  return { width: Math.min(most, Math.max(64, 2 * EDGE + last * step)), step, last, dot: Math.min(5.5, Math.max(4, step * 0.6)) };
}

export interface Line { color: number; d: string }
export interface Dot { sha: string; x: number; y: number; color: number; merge: boolean; head: boolean }

/**
 * Linee e punti delle righe da first a last. Un arco va dal centro di una riga a quello della riga sotto, quindi unisce la
 * metà bassa dell'una e la metà alta dell'altra. Le linee dello stesso colore sono un tracciato solo.
 */
export function drawGraph(rows: readonly LogRow[], first: number, last: number, { step, last: edge }: Spread, head: string | null): { lines: Line[]; dots: Dot[] } {
  const x = (lane: number) => EDGE + Math.min(lane, edge) * step;
  const y = (row: number) => (row - first) * ROW + ROW / 2;
  const paths = new Map<number, string>();
  const add = (color: number, d: string) => paths.set(color, (paths.get(color) ?? '') + d);
  for (let n = Math.max(0, first - 1); n < Math.min(last, rows.length); n++) {
    const below = rows[n + 1]?.lane.top;
    for (const edge of rows[n]!.lane.bottom) {
      const to = below?.find((e) => e.from === edge.to)?.to ?? edge.to;
      const [from, down] = [x(edge.from), y(n)];
      const end = x(to);
      add(edge.color, from === end ? `M${from} ${down}v${ROW}` : `M${from} ${down}C${from} ${down + 20} ${end} ${down + 14} ${end} ${down + ROW}`);
    }
  }
  const dots = rows.slice(first, last).map(({ commit, lane }, n) => ({ sha: commit.sha, x: x(lane.col), y: y(first + n), color: lane.color, merge: lane.merge, head: commit.sha === head }));
  return { lines: [...paths].sort(([a], [b]) => a - b).map(([color, d]) => ({ color, d })), dots };
}
