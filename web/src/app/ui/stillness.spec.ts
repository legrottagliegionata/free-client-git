import { TestBed } from '@angular/core/testing';
import { QUIET_MS } from './phase-guard';
import { Stillness } from './stillness';

describe('un clic vale solo sulla riga che l\'utente ha visto', () => {
  let still: Stillness;
  let now = 0;
  const ROW = 29;
  const rows = (...names: string[]) => names.map((name, n) => [name, n * ROW] as const);
  const click = (ago = 0, x = 100, y = 50) => { const event = new MouseEvent('click', { clientX: x, clientY: y }); Object.defineProperty(event, 'timeStamp', { value: now - ago }); return event; };
  const at = (ms: number) => { now = ms; };

  beforeEach(() => {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    TestBed.configureTestingModule({ providers: [{ provide: QUIET_MS, useValue: 500 }] });
    still = TestBed.runInInjectionContext(() => new Stillness(ROW));
    at(1_000);
    still.placed(0, rows('a', 'b', 'c', 'd'));
  });
  afterEach(() => { vi.restoreAllMocks(); TestBed.resetTestingModule(); });
  /** Il clic vale, e poco dopo la riga se ne va. */
  const take = (key: string, ...left: string[]) => { expect(still.ready(key, click())).toBe(true); still.accepted([key], click()); now += 120; still.placed(0, rows(...left)); };

  it('dopo un proprio clic la riga che sale vale 250 ms dopo quel clic, se il puntatore è fermo', () => {
    take('a', 'b', 'c', 'd');
    at(1_240);
    expect([still.ready('b', click()), still.waits('b')]).toEqual([false, true]);
    at(1_250);
    expect([still.ready('b', click()), still.waits('b')]).toEqual([true, false]);
    // E così via, uno dopo l'altro.
    at(1_300);
    take('b', 'c', 'd');
    at(1_600);
    expect(still.ready('c', click())).toBe(true);
  });

  it('un doppio clic ne mette in stage uno solo', () => {
    take('a', 'b', 'c', 'd');
    for (const ms of [130, 180, 249]) { at(1_000 + ms); expect(still.ready('b', click())).toBe(false); }
  });

  it('se il puntatore si è mosso, la riga nuova deve stare ferma 300 ms', () => {
    take('a', 'b', 'c', 'd');
    at(1_300);
    expect(still.ready('c', click(0, 100, 50 + ROW))).toBe(false);
    // Un tremolio della mano non è uno spostamento.
    expect(still.ready('b', click(0, 102, 49))).toBe(true);
    at(1_420);
    expect(still.ready('c', click(0, 100, 50 + ROW))).toBe(true);
  });

  it.each([
    ['ne compare una nuova', ['x', 'b', 'c', 'd'], 0],
    ['ne sparisce anche un\'altra', ['c', 'd'], 0],
    ['cambiano di ordine', ['c', 'b', 'd'], 0],
    ['si sposta tutto l\'elenco', ['b', 'c', 'd'], 80],
  ])('se insieme %s lo spostamento viene da fuori, e servono 300 ms', (_, left, top) => {
    still.accepted(['a'], click());
    at(1_120);
    still.placed(top, rows(...left));
    at(1_400);
    expect([still.ready(left[0]!, click()), still.waits(left[0]!)]).toEqual([false, true]);
    at(1_420);
    expect([still.ready(left[0]!, click()), still.waits(left[0]!)]).toEqual([true, false]);
  });

  it('uno spostamento da fuori conta anche se subito dopo ne arriva uno proprio', () => {
    still.accepted(['b'], click());
    at(1_100);
    still.placed(0, rows('x', 'a', 'b', 'c', 'd'));
    at(1_120);
    still.placed(0, rows('x', 'a', 'c', 'd'));
    at(1_390);
    expect(still.ready('c', click())).toBe(false);
    at(1_400);
    expect(still.ready('c', click())).toBe(true);
  });

  it('togliendo dallo stage il file sale nell\'elenco sopra, e questo scende di una riga: è lo stesso proprio clic', () => {
    still.accepted(['c'], click());
    at(1_120);
    still.placed(ROW, rows('a', 'b', 'd'));
    at(1_260);
    expect(still.ready('b', click())).toBe(true);
  });

  it('chi non si è spostato vale sempre; due righe uguali si distinguono da dove stanno', () => {
    take('d', 'a', 'b', 'c');
    expect([still.ready('a', click()), still.waits('a')]).toEqual([true, false]);
    still = TestBed.runInInjectionContext(() => new Stillness());
    still.placed(0, [['0 uguale', 0, 'uguale'], ['90 uguale', 0, 'uguale']]);
    at(2_000);
    still.accepted(['uguale'], click());
    at(2_100);
    still.placed(0, [['0 uguale', 0, 'uguale']]);
    expect(still.ready('0 uguale', click())).toBe(false);
    at(2_250);
    expect(still.ready('0 uguale', click())).toBe(true);
  });
});
