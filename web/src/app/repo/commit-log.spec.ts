import type { Commit, LogPage } from '../../../../shared/api';
import { ApiError, type LogQuery } from '../core/api';
import { CommitLog, PAGE } from './commit-log';

const commit = (n: number | string, parent?: number | string): Commit => ({ sha: `c${n}`, parents: parent === undefined ? [] : [`c${parent}`], author: 'A', date: 0, refs: [], subject: `commit ${n}` });
/** Storia lineare di tanti commit: il primo è il più recente. */
const line = (count: number) => Array.from({ length: count }, (_, n) => commit(count - n, n === count - 1 ? undefined : count - n - 1));

class Source {
  all = line(1000);
  version = 'v1';
  asked: LogQuery[] = [];
  trunk: string | null = null;
  gate: Promise<void> | null = null;
  failure: Error | null = null;
  readonly ask = async (query: LogQuery): Promise<LogPage> => {
    this.asked.push(query);
    const [all, version] = [this.all, this.version];
    await this.gate;
    if (this.failure) throw this.failure;
    if (query.known === version) return { commits: [], more: false, version, shallow: false, unchanged: true };
    const [from, limit] = [query.skip ?? 0, query.limit ?? PAGE];
    return { commits: all.slice(from, from + limit), more: all.length > from + limit, version, shallow: false, ...(from ? {} : { refs: ['refs/heads/main'], trunk: this.trunk }) };
  };
  hold(): () => void { let release = () => {}; this.gate = new Promise((ok) => { release = () => { this.gate = null; ok(); }; }); return release; }
}
const settle = () => new Promise((ok) => setTimeout(ok));
const subjects = (log: CommitLog) => log.rows().map((r) => r.commit.sha);

describe('pagine del grafo', () => {
  let source: Source;
  let log: CommitLog;
  beforeEach(async () => {
    source = new Source();
    log = new CommitLog(source.ask);
    log.open(null);
    await settle();
  });

  it('legge una pagina alla volta e prosegue le corsie', async () => {
    expect([log.rows().length, log.more(), log.loaded(), log.refs()]).toEqual([300, true, true, ['refs/heads/main']]);
    await log.next(); await log.next(); await log.next();
    expect([log.rows().length, log.more()]).toEqual([1000, false]);
    expect(subjects(log)).toEqual(source.all.map((c) => c.sha));
    expect(log.rows()[300]!.lane.top).toHaveLength(1);
    await log.next();
    expect(source.asked).toHaveLength(4);
  });

  it('una rilettura chiede in una volta sola quanto c\'è già, e se non è cambiato nulla le righe restano le stesse', async () => {
    await log.next();
    const before = log.rows();
    await log.refresh();
    expect(source.asked.at(-1)).toEqual({ ref: null, limit: 900, known: 'v1' });
    expect(log.rows()).toBe(before);
  });

  it('commit nuovi in cima: chi mostra il grafo lo sa prima, e le pagine dopo non saltano né ripetono nulla', async () => {
    const seen: number[] = [];
    log.replacing = (next) => seen.push(next.length, log.rows().length);
    source.all = [commit('nuovo', 1000), ...source.all];
    source.version = 'v2';
    await log.refresh();
    expect([seen, subjects(log)[0], log.rows().length]).toEqual([[300, 300], 'cnuovo', 300]);
    await log.next();
    expect(subjects(log)).toEqual(source.all.slice(0, 600).map((c) => c.sha));
  });

  it('se sopra ne arrivano moltissimi, ciò che si sta guardando resta nell\'elenco', async () => {
    log.inView = () => ['c990', 'c989'];
    source.all = [...Array.from({ length: 2000 }, (_, n) => commit(`nuovo${n}`, n === 1999 ? 1000 : `nuovo${n + 1}`)), ...source.all];
    source.version = 'v2';
    await log.refresh();
    expect([log.indexOf('c990'), log.more()]).toEqual([2010, true]);
    expect(log.rows().length).toBeLessThan(2300);
    await log.next();
    expect(subjects(log)).toEqual(source.all.slice(0, log.rows().length).map((c) => c.sha));
  });

  it('il commit scelto resta tra le righe anche se sopra ne arrivano molti e non è in vista', async () => {
    await log.next();
    log.chosen = () => 'c420';
    source.all = [...Array.from({ length: 2000 }, (_, n) => commit(`nuovo${n}`, n === 1999 ? 1000 : `nuovo${n + 1}`)), ...source.all];
    source.version = 'v2';
    await log.refresh();
    expect(log.indexOf('c420')).toBe(2580);
    // Non c'è più: lo si cerca una volta, e da allora non costa nulla.
    source.all = source.all.slice(0, 2500);
    source.version = 'v3';
    await log.refresh();
    expect(log.indexOf('c420')).toBe(-1);
    const asked = source.asked.length;
    source.version = 'v4';
    await log.refresh();
    expect(source.asked.length - asked).toBe(1);
  });

  it('dopo un cambio di branch i commit di quello prima non restano: subito se c\'è un errore, altrimenti dopo un momento', async () => {
    source.failure = new ApiError('Errore 500', 500);
    log.open('refs/heads/altro');
    await settle();
    expect([log.rows().length, log.error(), log.loaded()]).toEqual([0, 'Errore 500', false]);
    source.failure = null;
    log.retry();
    await settle();
    expect(log.rows().length).toBe(300);
    const release = source.hold();
    log.open(null);
    expect(log.rows().length).toBe(300);
    await new Promise((ok) => setTimeout(ok, 200));
    expect(log.rows().length).toBe(0);
    release();
    await settle();
    expect(log.rows().length).toBe(300);
  });

  it('il branch di integrazione ha il suo colore dalla prima pagina in poi, e cambia se cambia la scelta', async () => {
    source.trunk = 'c1000';
    source.version = 'v2';
    await log.refresh();
    await log.next();
    expect(new Set(log.rows().map((r) => r.lane.color))).toEqual(new Set([1]));
    source.trunk = null;
    source.version = 'v3';
    await log.refresh();
    expect(log.rows().some((r) => r.lane.color === 1)).toBe(false);
  });

  it('una pagina letta dopo un cambiamento non si accoda: si rilegge tutto', async () => {
    source.all = [commit('nuovo', 1000), ...source.all];
    source.version = 'v2';
    await log.next();
    expect(subjects(log)).toEqual(source.all.slice(0, 300).map((c) => c.sha));
    await log.next();
    expect(subjects(log)).toEqual(source.all.slice(0, 600).map((c) => c.sha));
  });

  it('una risposta in ritardo non prende il posto del branch scelto dopo', async () => {
    const release = source.hold();
    log.open('refs/heads/vecchio');
    source.gate = null;
    source.all = line(2);
    source.version = 'v3';
    log.open('refs/heads/nuovo');
    await settle();
    release();
    await settle();
    expect([log.scope(), log.rows().length]).toEqual(['refs/heads/nuovo', 2]);
  });

  it('se si chiede di rileggere durante una rilettura ne segue una sola', async () => {
    const release = source.hold();
    const before = source.asked.length;
    void log.refresh(); void log.refresh(); void log.refresh();
    release();
    await settle();
    expect(source.asked.length - before).toBe(2);
  });

  it('un branch che non esiste più riporta a tutti i branch, e si sa quale era', async () => {
    source.failure = new ApiError('Riferimento non valido', 400, 'invalid');
    const { ask } = source;
    log = new CommitLog((query) => { if (query.ref === null) source.failure = null; return ask(query); });
    log.open('refs/heads/eliminato');
    await settle();
    expect([log.gone(), log.scope(), log.rows().length, log.error()]).toEqual(['refs/heads/eliminato', null, 300, null]);
  });

  it('se una pagina non arriva si dice perché, e si riprova solo su richiesta', async () => {
    source.failure = new ApiError('Errore 500', 500);
    await log.next();
    const asked = source.asked.length;
    await log.next();
    expect([log.error(), log.rows().length, source.asked.length]).toEqual(['Errore 500', 300, asked]);
    source.failure = null;
    log.retry();
    await settle();
    await log.next();
    expect([log.error(), log.rows().length]).toEqual([null, 600]);
  });
});
