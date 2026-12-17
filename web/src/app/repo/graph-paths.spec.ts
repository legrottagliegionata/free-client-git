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

  it('la colonna ha una larghezza massima: con molte corsie si avvicinano, e oltre il limite stanno insieme sul bordo', () => {
    expect([spreadOf(1, 208).width, spreadOf(4, 208).width, spreadOf(4, 208).step]).toEqual([64, 98, 18]);
    expect([spreadOf(19, 208).width, spreadOf(19, 208).step]).toEqual([206, 9]);
    const many = spreadOf(200, 208);
    expect([many.step, many.width <= 208, many.last]).toEqual([7, true, 23]);
    const dots = drawGraph(rowsOf([...Array.from({ length: 60 }, (_, n) => `t${n}:z`), 'z'].join(' ')), 0, 60, spreadOf(60, 208), null).dots;
    expect(Math.max(...dots.map((d) => d.x))).toBeLessThan(208);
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
