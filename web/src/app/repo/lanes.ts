export interface Edge { from: number; to: number; color: number }
/** Una riga del grafo. top: archi dal bordo in alto al centro; bottom: dal centro al bordo in basso. Quelli di passaggio vanno dritti. */
export interface LaneRow { col: number; color: number; top: Edge[]; bottom: Edge[]; merge: boolean }

/** Quanti colori ci sono in styles.css: --lane-0, --lane-1… */
export const LANE_COLORS = 8;
/** Quello del branch di integrazione: nessun altro ramo lo usa. */
export const TRUNK_COLOR = 1;

/** Corsia aperta: aspetta il commit sha. L'arco che la attraversa è sempre lo stesso oggetto, perché le righe sono molte. */
interface Lane { sha: string; color: number; straight: Edge }

const after = (color: number): number => { const next = (color + 1) % LANE_COLORS; return next === TRUNK_COLOR ? after(next) : next; };

/**
 * Assegna le corsie un commit alla volta, dal più recente: ogni pagina prosegue da quella prima. trunk è il commit da cui
 * comincia il branch di integrazione: lungo i suoi primi genitori il colore è sempre TRUNK_COLOR, in qualunque corsia.
 */
export function createLanes(trunk: string | null = null): (c: { sha: string; parents: string[] }) => LaneRow {
  const lanes: (Lane | null)[] = [];
  let next = 0;
  /** Il prossimo commit del branch di integrazione. */
  let awaited = trunk;

  const pick = (): number => {
    const used = new Set(lanes.map((l) => l?.color));
    let color = next;
    for (let n = 0; n < LANE_COLORS && used.has(color); n++) color = after(color);
    next = after(color);
    return color;
  };
  const open = (sha: string, color = pick()): number => {
    const hole = lanes.indexOf(null);
    const at = hole < 0 ? lanes.length : hole;
    lanes[at] = { sha, color, straight: { from: at, to: at, color } };
    return at;
  };

  return ({ sha, parents }) => {
    const top: Edge[] = [];
    const bottom: Edge[] = [];
    const main = sha === awaited;
    // Se il commit è atteso da più rami resta nella corsia del branch di integrazione, altrimenti nella prima.
    const own = main ? lanes.findIndex((l) => l?.sha === sha && l.color === TRUNK_COLOR) : -1;
    const waiting = own < 0 ? lanes.findIndex((l) => l?.sha === sha) : own;
    const col = waiting < 0 ? open(sha, main ? TRUNK_COLOR : undefined) : waiting;
    const color = main ? TRUNK_COLOR : lanes[col]!.color;
    if (main) awaited = parents[0] ?? null;
    lanes.forEach((lane, at) => {
      if (!lane) return;
      if (lane.sha !== sha) { top.push(lane.straight); bottom.push(lane.straight); return; }
      if (at !== col) top.push({ from: at, to: col, color: lane.color });
      else if (waiting >= 0) top.push(lane.straight);
      lanes[at] = null;
    });
    parents.forEach((parent, n) => {
      if (n === 0) {
        const straight = { from: col, to: col, color };
        lanes[col] = { sha: parent, color, straight };
        bottom.push(straight);
        return;
      }
      const known = lanes.findIndex((l) => l?.sha === parent);
      const to = known < 0 ? open(parent) : known;
      bottom.push({ from: col, to, color: lanes[to]!.color });
    });
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    return { col, color, top, bottom, merge: parents.length > 1 };
  };
}
