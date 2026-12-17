import { createLanes } from './lanes';
import { drawGraph, spreadOf } from './graph-paths';
import type { LogRow } from './commit-log';

const rowsOf = (text: string): LogRow[] => {
  const lane = createLanes();
  return text.split(' ').map((item) => {
    const [sha, parents] = item.split(':') as [string, string | undefined];
    const commit = { sha, parents: parents?.split(',') ?? [], author: '', date: 0, refs: [], subject: '' };
    return { commit, lane: lane(commit) };
  });
};

describe('disegno del grafo', () => {
  const spread = spreadOf(3, 208);

  it('la colonna ha una larghezza massima: con molte corsie si avvicinano, e quelle che non ci stanno non si disegnano', () => {
    expect([spreadOf(1, 208).width, spreadOf(4, 208).width, spreadOf(4, 208).step]).toEqual([64, 98, 18]);
    expect([spreadOf(19, 208).width, spreadOf(19, 208).step]).toEqual([206, 9]);
    const many = spreadOf(200, 208);
    // Dopo l'ultima corsia disegnata resta il posto di una, poi i punti senza corsia e il loro numero.
    expect(many).toMatchObject({ step: 7, width: 208, visible: 21, edge: 176 });
    const dots = drawGraph(rowsOf([...Array.from({ length: 60 }, (_, n) => `t${n}:z`), 'z'].join(' ')), 0, 60, spreadOf(60, 208), null).dots;
    expect(Math.max(...dots.map((d) => d.x))).toBeLessThan(208);
  });

  /** Storia a caso con molti rami aperti insieme. */
  const randomRows = (seed: number, size: number): LogRow[] => {
    const random = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % max; };
    return rowsOf(Array.from({ length: size }, (_, n) => {
      const parents = new Set([n + 1 + random(40), ...(random(3) ? [] : [n + 1 + random(60)]), ...(random(25) ? [] : [n + 1 + random(60)])].filter((p) => p < size));
      return `c${n}${parents.size ? `:${[...parents].map((p) => `c${p}`).join(',')}` : ''}`;
    }).join(' '));
  };

  it.each([96, 152, 208, 260])('in %i pixel una linea continua porta sempre da un commit a un suo genitore, e un punto senza posto non ha linee', (most) => {
    let [followed, crowded] = [0, 0];
    for (let seed = 1; seed <= 40; seed++) {
      const rows = randomRows(seed * 7919, 120);
      const lanes = Math.max(...rows.flatMap((r) => [r.lane.col, ...r.lane.bottom.map((e) => e.to)])) + 1;
      const spread = spreadOf(lanes, most);
      const { lines, dots } = drawGraph(rows, 0, rows.length, spread, null);
      const dotAt = new Map(dots.map((d, n) => [`${d.x} ${d.y}`, n]));
      const down = new Map<string, string[]>();
      for (const { d } of lines) for (const part of d.match(/M[^M]+/g) ?? []) {
        const [x, y] = part.slice(1).split(/[ vC]/).map(Number) as [number, number];
        const to = part.includes('v') ? `${x} ${y + 32}` : part.split(' ').slice(-2).join(' ');
        down.set(`${x} ${y}`, [...down.get(`${x} ${y}`) ?? [], to]);
      }
      rows.forEach((row, n) => {
        const reached: string[] = [];
        for (let next of down.get(`${dots[n]!.x} ${dots[n]!.y}`) ?? []) {
          for (;;) {
            const at = dotAt.get(next);
            if (at !== undefined) { reached.push(rows[at]!.commit.sha); break; }
            const on = new Set(down.get(next));
            if (!on.size) break; // oltre l'ultima riga
            expect(on.size, `${most} ${seed} riga ${n}: la linea si divide dove non c'è un commit`).toBe(1);
            next = [...on][0]!;
          }
        }
        followed += reached.length;
        expect(row.commit.parents, `${most} ${seed} riga ${n}`).toEqual(expect.arrayContaining(reached));
      });
      // Con tutte le corsie al loro posto non manca nessun genitore.
      if (spread.width < most) continue;
      crowded++;
      expect(Math.max(...dots.map((d) => d.x))).toBeLessThan(most);
    }
    expect([followed > 1000, crowded > 0]).toEqual([true, true]);
  });

  it('un ramo si apre e si richiude con una curva alta una riga, e le linee arrivano al centro dei punti', () => {
    const { lines, dots } = drawGraph(rowsOf('m:b,f f:a b:a a'), 0, 4, spread, 'f');
    expect(dots.map((d) => [d.x, d.y, d.merge, d.head])).toEqual([[22, 16, true, false], [40, 48, false, true], [22, 80, false, false], [22, 112, false, false]]);
    expect(lines.map((l) => l.d)).toEqual(['M22 16v32M22 48v32M22 80v32', 'M22 16C22 36 40 30 40 48M40 48v32M40 80C40 100 22 94 22 112']);
  });

  it('una finestra a metà della storia comincia dalla riga sopra, così le linee non si interrompono', () => {
    const rows = rowsOf('e:d d:c c:b b:a a');
    expect(drawGraph(rows, 2, 4, spread, null).lines[0]!.d).toBe('M22 -16v32M22 16v32M22 48v32');
    expect(drawGraph(rows, 4, 5, spread, null).lines[0]!.d).toBe('M22 -16v32');
  });
});
