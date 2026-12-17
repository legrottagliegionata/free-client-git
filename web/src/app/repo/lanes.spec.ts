import { createLanes, LANE_COLORS, type LaneRow } from './lanes';

/** "a:b,c" è il commit a con genitori b e c, dal più recente. */
const place = (text: string): LaneRow[] => {
  const lane = createLanes();
  return text.split(' ').map((item) => {
    const [sha, parents] = item.split(':') as [string, string | undefined];
    return lane({ sha, parents: parents ? parents.split(',') : [] });
  });
};
const cols = (rows: LaneRow[]) => rows.map((r) => r.col);
const ways = (edges: LaneRow['top']) => edges.map((e) => `${e.from}>${e.to}`).sort();

describe('corsie del grafo', () => {
  it('storia lineare: sempre colonna 0', () => {
    const rows = place('d:c c:b b:a a');
    expect(cols(rows)).toEqual([0, 0, 0, 0]);
    expect(new Set(rows.map((r) => r.color)).size).toBe(1);
    expect(rows.map((r) => [ways(r.top), ways(r.bottom)])).toEqual([[[], ['0>0']], [['0>0'], ['0>0']], [['0>0'], ['0>0']], [['0>0'], []]]);
  });

  it('la seconda corsia si apre al merge e si richiude al commit comune', () => {
    const rows = place('m:b,f f:a b:a a:z z');
    expect(cols(rows)).toEqual([0, 1, 0, 0, 0]);
    expect(rows.map((r) => r.merge)).toEqual([true, false, false, false, false]);
    expect(ways(rows[0]!.bottom)).toEqual(['0>0', '0>1']);
    expect(ways(rows[2]!.bottom)).toEqual(['0>0', '1>1']);
    expect([ways(rows[3]!.top), ways(rows[3]!.bottom)]).toEqual([['0>0', '1>0'], ['0>0']]);
    expect(rows[1]!.color).not.toBe(rows[0]!.color);
    // L'arco ha il colore del ramo a cui porta, e quello che rientra tiene il proprio.
    expect(rows[0]!.bottom.find((e) => e.to === 1)!.color).toBe(rows[1]!.color);
    expect(rows[3]!.top.find((e) => e.from === 1)!.color).toBe(rows[1]!.color);
  });

  it('un merge con 3 genitori ha tre archi in basso', () => {
    const [merge] = place('m:a,b,c a:z b:z c:z z');
    expect(ways(merge!.bottom)).toEqual(['0>0', '0>1', '0>2']);
  });

  it('due radici: nessun arco sospeso', () => {
    const rows = place('b2:b1 a2:a1 b1 a1');
    expect(rows.at(-1)!.bottom).toEqual([]);
    expect(ways(rows[2]!.bottom)).toEqual(['1>1']);
    expect(rows.at(-1)!.col).toBe(1);
  });

  it('un genitore che ha già una corsia non ne apre un\'altra', () => {
    const rows = place('x:a m:b,a b:a a');
    expect(ways(rows[1]!.bottom)).toEqual(['0>0', '1>0', '1>1']);
    expect(Math.max(...cols(rows))).toBe(1);
  });

  it('corsie aperte insieme hanno colori diversi finché ce ne sono', () => {
    const rows = place([...Array.from({ length: LANE_COLORS }, (_, n) => `t${n}:z`), 'z'].join(' '));
    expect(new Set(rows.slice(0, -1).map((r) => r.color)).size).toBe(LANE_COLORS);
    expect(Math.max(...rows.map((r) => r.color))).toBeLessThan(LANE_COLORS);
  });

  it('due pagine da 300 danno lo stesso risultato di una da 600', () => {
    let seed = 7;
    const random = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % max; };
    const history = Array.from({ length: 600 }, (_, n) => ({
      sha: `c${n}`, parents: [...new Set([n + 1 + random(3), ...(random(4) ? [] : [n + 2 + random(20)]), ...(random(30) ? [] : [n + 5 + random(40)])])].map((p) => `c${p}`),
    }));
    const whole = history.map(createLanes());
    const lane = createLanes();
    const pages = [...history.slice(0, 300).map(lane), ...history.slice(300).map(lane)];
    expect(pages).toEqual(whole);
    // Ogni arco che entra in una riga esce da quella sopra.
    for (let n = 1; n < whole.length; n++) expect(new Set(whole[n]!.top.map((e) => e.from))).toEqual(new Set(whole[n - 1]!.bottom.map((e) => e.to)));
  });
});
