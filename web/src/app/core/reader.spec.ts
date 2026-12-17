import { Reader } from './reader';

const later = <T>() => { let ok!: (value: T) => void; let ko!: (error: Error) => void; const promise = new Promise<T>((a, b) => { ok = a; ko = b; }); return { promise, ok, ko }; };

describe('una lettura alla volta', () => {
  it('vale solo l\'ultima chiesta, anche se quella prima risponde dopo o fallisce', async () => {
    const reader = new Reader<string>();
    const [first, second, third] = [later<string>(), later<string>(), later<string>()];
    const signals: AbortSignal[] = [];
    const done = [first, second, third].map((l) => reader.read((signal) => { signals.push(signal); return l.promise; }));
    third.ok('terza'); await done[2];
    first.ok('prima'); second.ko(new Error('no')); await Promise.all(done);
    expect([reader.value(), reader.error(), reader.busy(), signals.map((s) => s.aborted)]).toEqual(['terza', null, false, [true, true, false]]);
  });

  it('ciò che si sostituisce resta un momento, poi sparisce; in una rilettura resta sempre', async () => {
    vi.useFakeTimers();
    try {
      const reader = new Reader<string>();
      await reader.read(async () => 'uno');
      const answer = later<string>();
      const reading = reader.read(() => answer.promise);
      vi.advanceTimersByTime(100);
      expect(reader.value()).toBe('uno');
      vi.advanceTimersByTime(100);
      expect(reader.value()).toBeNull();
      answer.ok('due'); await reading;
      const again = later<string>();
      const rereading = reader.read(() => again.promise, { keep: true });
      vi.advanceTimersByTime(1000);
      again.ko(new Error('no')); await rereading;
      expect([reader.value(), reader.error()]).toEqual(['due', null]);
    } finally { vi.useRealTimers(); }
  });

  it('un errore prende il posto di ciò che c\'era, e una lettura riuscita lo toglie', async () => {
    const reader = new Reader<string>();
    await reader.read(async () => 'uno');
    await reader.read(async () => { throw new Error('rotto'); });
    expect([reader.value(), reader.error()]).toEqual([null, 'rotto']);
    await reader.read(async () => 'due');
    expect([reader.value(), reader.error()]).toEqual(['due', null]);
  });
});
