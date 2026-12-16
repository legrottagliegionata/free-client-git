// Assegna le corsie del grafo in modo incrementale: ogni pagina di commit prosegue da quella prima.
export function createLanes() {
  const lanes = []; // corsia -> { sha atteso, color } oppure null
  let nextColor = 0;
  const free = () => {
    const i = lanes.indexOf(null);
    return i < 0 ? lanes.length : i;
  };
  return function place({ sha, parents }) {
    let col = lanes.findIndex((l) => l?.sha === sha);
    const isTip = col < 0;
    if (isTip) {
      col = free();
      lanes[col] = { sha, color: nextColor++ };
    }
    const color = lanes[col].color;
    const top = [];
    const bottom = [];
    lanes.forEach((lane, i) => {
      if (!lane) return;
      if (lane.sha === sha) {
        if (!(isTip && i === col)) top.push({ from: i, to: col, color: lane.color });
        lanes[i] = null;
      } else {
        top.push({ from: i, to: i, color: lane.color });
        bottom.push({ from: i, to: i, color: lane.color });
      }
    });
    parents.forEach((parent, n) => {
      let to = n === 0 ? col : lanes.findIndex((l) => l?.sha === parent);
      if (n === 0) lanes[col] = { sha: parent, color };
      else if (to < 0) {
        to = free();
        lanes[to] = { sha: parent, color: nextColor++ };
      }
      bottom.push({ from: col, to, color: lanes[to].color });
    });
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    return { col, color, top, bottom, merge: parents.length > 1 };
  };
}
