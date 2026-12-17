export interface Edge { from: number; to: number; color: number }
/** Una riga del grafo. top: archi dal bordo in alto al centro; bottom: dal centro al bordo in basso. Quelli di passaggio vanno dritti. */
export interface LaneRow { col: number; color: number; top: Edge[]; bottom: Edge[]; merge: boolean }

/** Quanti colori ci sono in styles.css: --lane-0, --lane-1… */
export const LANE_COLORS = 8;

/** Corsia aperta: aspetta il commit sha. L'arco che la attraversa è sempre lo stesso oggetto, perché le righe sono molte. */
interface Lane { sha: string; color: number; straight: Edge }

/** Assegna le corsie un commit alla volta, dal più recente: ogni pagina prosegue da quella prima. */
export function createLanes(): (c: { sha: string; parents: string[] }) => LaneRow {
  const lanes: (Lane | null)[] = [];
  let next = 0;

  const open = (sha: string): number => {
    const used = new Set(lanes.map((l) => l?.color));
    let color = next;
    for (let n = 0; n < LANE_COLORS && used.has(color); n++) color = (color + 1) % LANE_COLORS;
    next = (color + 1) % LANE_COLORS;
    const hole = lanes.indexOf(null);
    const at = hole < 0 ? lanes.length : hole;
    lanes[at] = { sha, color, straight: { from: at, to: at, color } };
    return at;
  };

  return ({ sha, parents }) => {
    const top: Edge[] = [];
    const bottom: Edge[] = [];
    const waiting = lanes.findIndex((l) => l?.sha === sha);
    const col = waiting < 0 ? open(sha) : waiting;
    const { color } = lanes[col]!;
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
