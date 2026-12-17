import { signal } from '@angular/core';
import { RowWindow } from './window';

describe('finestra su un elenco lungo', () => {
  it('poche righe oltre quelle visibili, e si muove a blocchi', () => {
    const rows = new RowWindow(() => 10_000, (n) => n * 20);
    rows.height.set(400);
    const before = rows.range();
    expect(before.first).toBe(0);
    expect(before.last).toBeLessThan(50);
    rows.top.set(20);
    expect(rows.range()).toBe(before);
    rows.top.set(100_000);
    const { first, last } = rows.range();
    expect([first <= 5000 - 10, last >= 5020 + 10, last - first < 60, rows.start()]).toEqual([true, true, true, first * 20]);
    rows.top.set(1e9);
    expect(rows.range().last).toBe(10_000);
  });

  it('un elenco vuoto o più corto della finestra non esce dai limiti', () => {
    const count = signal(0);
    const rows = new RowWindow(count, (n) => n * 20);
    rows.height.set(400);
    expect([rows.range(), rows.total()]).toEqual([{ first: 0, last: 0 }, 0]);
    count.set(3);
    expect(rows.range()).toEqual({ first: 0, last: 3 });
  });

  it('righe di altezza diversa: trova quella giusta e dice di quanto scorrere', () => {
    const rows = new RowWindow(() => 100, (n) => n * 20 + (n > 10 ? 8 : 0));
    rows.height.set(100);
    expect([rows.at(0), rows.at(219), rows.at(227), rows.at(228)]).toEqual([0, 10, 10, 11]);
    expect([rows.reveal(2), rows.reveal(20)]).toEqual([null, 20 * 20 + 8 + 20 - 100]);
    rows.top.set(500);
    expect(rows.reveal(3)).toBe(60);
  });
});
