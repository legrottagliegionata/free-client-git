import { afterEach, describe, expect, it } from 'vitest';
import { enqueueIdle, inTurn, queueState, type Priority } from '../server/git/queue';

const EMPTY = { running: 0, waiting: 0, slots: 0 };
const pause = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
const never = () => new AbortController().signal;

/** Lavoro che resta in corso finché non si chiama end. */
function held(key: string, priority: Priority | null, signal = never()) {
  let end!: () => void;
  const gate = new Promise<void>((r) => { end = r; });
  const state = { started: false };
  const done = inTurn({ key, priority, signal }, async () => { state.started = true; await gate; });
  void done.catch(() => {});
  return { state, done, end };
}

describe('turni dei repository e posti di rete', () => {
  afterEach(() => expect(queueState()).toEqual(EMPTY));

  it('un\'operazione di rete che aspetta non tiene il repository: quelle locali le passano davanti', async () => {
    const four = ['a', 'b', 'c', 'd'].map((key) => held(key, 'group'));
    const waiting = held('e', 'user');
    await pause();
    expect(queueState()).toEqual({ running: 4, waiting: 1, slots: 4 });
    for (let i = 0; i < 2; i++) await inTurn({ key: 'e', priority: null, signal: never() }, async () => {});
    const local = held('e', null);
    await pause();
    expect([local.state.started, waiting.state.started]).toEqual([true, false]);
    four[0]!.end();
    await pause();
    expect(waiting.state.started).toBe(false); // c'è un posto, ma il repository è occupato
    expect(queueState().slots).toBe(3); // e chi aspetta non prende neppure quello
    local.end();
    await pause();
    expect(waiting.state.started).toBe(true);
    for (const w of [...four, waiting]) w.end();
    await waiting.done;
    await Promise.all(four.map((w) => w.done));
  });

  it('i posti liberi vanno prima all\'utente, poi ai gruppi, poi al fetch automatico, in ordine di richiesta', async () => {
    const four = ['a', 'b', 'c', 'd'].map((key) => held(key, 'group'));
    const order: string[] = [];
    const queued = (['auto', 'group', 'user', 'group', 'user', 'auto'] as const).map((priority, i) =>
      inTurn({ key: `k${i}`, priority, signal: never() }, async () => { order.push(`${priority}${i}`); }));
    await pause();
    four[0]!.end();
    await Promise.all(queued);
    expect(order).toEqual(['user2', 'user4', 'group1', 'group3', 'auto0', 'auto5']);
    for (const w of four) w.end();
    await Promise.all(four.map((w) => w.done));
  });

  it('chi ha chiesto prima parte prima, anche se arriva in coda dopo', async () => {
    const first = held('a', null);
    const order: number[] = [];
    const queued = [3_000_002, 3_000_001].map((n) => inTurn({ key: 'a', priority: null, order: n, signal: never() }, async () => { order.push(n); }));
    await pause();
    first.end();
    await Promise.all(queued);
    expect(order).toEqual([3_000_001, 3_000_002]);
  });

  it('un errore o un annullamento, in corso o in attesa, non lasciano occupato nulla', async () => {
    await expect(inTurn({ key: 'a', priority: 'user', signal: never() }, async () => { throw new Error('rotto'); })).rejects.toThrow('rotto');
    expect(queueState()).toEqual(EMPTY);
    const busy = held('a', null);
    for (const priority of [null, 'user', 'auto'] as const) {
      const stop = new AbortController();
      const waiting = held('a', priority, stop.signal);
      await pause();
      stop.abort();
      await expect(waiting.done).rejects.toMatchObject({ code: 'cancelled' });
      expect(waiting.state.started).toBe(false);
      expect(queueState()).toEqual({ running: 1, waiting: 0, slots: 0 });
    }
    busy.end();
    await busy.done;
    await expect(inTurn({ key: 'a', priority: 'user', signal: AbortSignal.abort() }, async () => {})).rejects.toMatchObject({ code: 'cancelled' });
    // Annullata dopo aver avuto il turno ma prima di iniziare.
    const late = new AbortController();
    const granted = held('a', 'user', late.signal);
    late.abort();
    await expect(granted.done).rejects.toMatchObject({ code: 'cancelled' });
    expect(granted.state.started).toBe(false);
  });

  it('il lavoro in secondo piano non si accoda se il repository ha già qualcosa, in corso o in attesa', async () => {
    const four = ['a', 'b', 'c', 'd'].map((key) => held(key, 'group'));
    const waiting = held('e', 'group');
    await pause();
    for (const key of ['a', 'e']) expect(enqueueIdle(key, never(), async () => {})).toBeNull();
    const idle = enqueueIdle('f', never(), async () => {});
    expect(idle).not.toBeNull();
    for (const w of [...four, waiting]) w.end();
    await Promise.all([idle, waiting.done, ...four.map((w) => w.done)]);
  });

  it('con 3000 operazioni a caso rispetta sempre le regole e alla fine non resta occupato nulla', async () => {
    let seed = 20261216;
    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
    const open = new Map<string, number>();
    const waitingLocal = new Map<string, number>();
    const add = (map: Map<string, number>, key: string, n: number) => map.set(key, (map.get(key) ?? 0) + n);
    const problems: string[] = [];
    const seen = { done: 0, failed: 0, cancelled: 0, full: 0 };
    let online = 0;
    const all: Promise<void>[] = [];
    for (let i = 0; i < 3000; i++) {
      const key = `r${random(9)}`;
      const priority = ([null, null, 'user', 'group', 'group', 'auto'] as const)[random(6)]!;
      const stop = new AbortController();
      const [turns, fails] = [random(4), random(8) === 0];
      let started = false;
      if (!priority) add(waitingLocal, key, 1);
      all.push(inTurn({ key, priority, signal: stop.signal }, async () => {
        started = true;
        if (!priority) add(waitingLocal, key, -1);
        else if (waitingLocal.get(key)) problems.push(`${i}: la rete è passata davanti a un'operazione locale`);
        add(open, key, 1);
        if (priority) online++;
        if (open.get(key)! > 1) problems.push(`${i}: due operazioni su ${key}`);
        if (online > 4) problems.push(`${i}: ${online} operazioni di rete`);
        if (online === 4) seen.full++;
        for (let t = 0; t < turns; t++) await pause();
        if (priority) online--;
        add(open, key, -1);
        if (fails) throw new Error('a caso');
      }).then(() => { seen.done++; }, (error) => {
        if (error.code === 'cancelled') seen.cancelled++; else seen.failed++;
      }));
      if (random(5) === 0) {
        setTimeout(() => {
          if (!started && !priority) add(waitingLocal, key, -1); // da qui non aspetta più
          started = true;
          stop.abort();
        }, random(4));
      }
      for (let t = 0; t < 10; t++) await Promise.resolve(); // chi ha avuto il turno comincia prima della richiesta seguente
      if (random(12) === 0) await pause();
    }
    await Promise.all(all);
    expect(problems).toEqual([]);
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(50); // tutti i casi sono capitati davvero
    expect(queueState()).toEqual(EMPTY);
  });
});
