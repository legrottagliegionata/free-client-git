import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { TestBed } from '@angular/core/testing';
import type { GroupLine, GroupResult, JobLine, ServerEvent, Workspace } from '../../../../shared/api';
import { startServer } from '../../../../server/http/server';
import { cleanupFixtures, makeRepo, type TestRepo } from '../../../../test/fixtures';
import { FakeApi, groupRow, repo as fakeRepo, workspace } from '../testing/fake-api';
import { pushState } from '../repo/push-state';
import { Api, ApiError } from './api';

type Server = Awaited<ReturnType<typeof startServer>>;

const collect = async <T>(lines: AsyncIterable<T>) => { const all: T[] = []; for await (const line of lines) all.push(line); return all; };
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('doveva fallire'); }, (error: ApiError) => ({ status: error.status, code: error.code }));
/** Pubblici per TypeScript ma non rotte: lines è il modo di leggerle. */
const NOT_ROUTES = ['constructor', 'lines', 'json', 'send'];

let server: Server;
let core: TestRepo;
let jdbc: TestRepo;
let api: Api;
const used = new Set<string>();
let chosen: string | null = '/progetti/à b';

beforeAll(async () => {
  // Prima di startServer: prepara anche l'ambiente isolato (GITWORKSPACES_HOME), senza il quale si scriverebbe nella configurazione vera.
  core = await makeRepo({ remote: true, branch: 'develop' });
  jdbc = await makeRepo({ remote: true, branch: 'develop' });
  // Mai la finestra di sistema vera: si aprirebbe sullo schermo di chi esegue i test.
  server = await startServer({ port: 0, webDir: core.path, chooser: { choose: async () => chosen, close() {} } });
  // Nel browser gli indirizzi sono relativi alla pagina servita dal server.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => real(new URL(path, `http://127.0.0.1:${server.port}`), init));
  localStorage.clear();
  history.replaceState(null, '', `/#c=${server.newCode('/progetti')}`);
  TestBed.resetTestingModule();
  const plain = TestBed.inject(Api);
  api = new Proxy(plain, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== 'function' || !Object.hasOwn(Api.prototype, name)) return value;
      return (...args: unknown[]) => { used.add(String(name)); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    },
  });
  await api.openSession();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  localStorage.clear();
  await server.close();
  cleanupFixtures();
});

describe('Api con il server vero', () => {
  const ws: Workspace = workspace('w1', { roots: [] });
  const idOf = async (repo: TestRepo) => (await api.repos('w1')).find((r) => r.path === repo.path)!.id;

  it('sessione, configurazione e stato dell\'interfaccia', async () => {
    expect(api.expired()).toBe(false);
    expect(location.hash).toBe('');
    expect(api.folder()).toBe('/progetti');
    expect(await api.ping()).toEqual({ app: 'gitworkspaces' });
    expect(await api.workspaces()).toEqual([]);
    ws.extra = [core.path, jdbc.path];
    expect(await api.saveWorkspaces([ws])).toEqual([ws]);
    expect(await api.workspaces()).toEqual([ws]);
    expect(await api.repository(core.path)).toMatchObject({ path: core.path, name: 'work' });
    await expect(api.repository('/')).rejects.toMatchObject({ status: 400, code: 'invalid' });
    expect(await api.ui()).toEqual({});
    await api.saveUi({ active: 'w1', workspaces: { w1: { tabs: ['a'] } } });
    await api.saveUi({ workspaces: { w2: { tabs: ['b'] } } }, true);
    expect(await api.ui()).toEqual({ active: 'w1', workspaces: { w1: { tabs: ['a'] }, w2: { tabs: ['b'] } } });
  });

  it('letture di un workspace e di un repository', async () => {
    expect((await api.repos('w1')).map((r) => r.path).sort()).toEqual([core.path, jdbc.path].sort());
    const id = await idOf(core);
    core.git('switch', '-c', 'feature/S3-1-prova');
    const sha = core.commit('S3-1 prova', { 'src/à b.txt': 'uno\n' });
    core.git('push', '-u', 'origin', 'HEAD');
    const all = await collect(api.status('w1'));
    expect(all.map((s) => s.id).sort()).toEqual((await api.repos('w1')).map((r) => r.id).sort());
    expect(await collect(api.status('w1', [id]))).toEqual([expect.objectContaining({ id, branch: 'feature/S3-1-prova', ahead: 0, integration: 'refs/remotes/origin/develop' })]);
    expect((await api.tickets('w1')).map((t) => t.code)).toEqual(['S3-1']);
    expect((await api.branches('w1', id)).map((b) => b.ref).sort()).toEqual(['refs/heads/develop', 'refs/heads/feature/S3-1-prova']);
    const log = await api.log('w1', id, { ref: 'refs/heads/feature/S3-1-prova' });
    expect([log.more, log.commits.map((c) => c.subject)]).toEqual([false, ['S3-1 prova', 'iniziale']]);
    expect((await api.log('w1', id, { skip: 1 })).commits.length).toBe(1);
    expect(await api.log('w1', id, { limit: 1, known: log.version })).toMatchObject({ unchanged: true, commits: [], version: log.version });
    expect(await api.commit('w1', id, sha)).toMatchObject({ sha, body: 'S3-1 prova', files: [{ code: 'A', path: 'src/à b.txt', added: 1, removed: 0 }] });
    expect((await api.diff('w1', id, { path: 'src/à b.txt' }, { sha })).hunks[0]!.lines).toEqual(['+uno']);
  });

  it('operazioni: righe di avanzamento, esito, commit sostituiti, annullamento', async () => {
    const id = await idOf(core);
    core.write('README.md', 'cambiato\n');
    expect((await api.diff('w1', id, { path: 'README.md' }, { staged: false })).hunks.length).toBe(1);
    const [line] = await collect(api.status('w1', [id]));
    expect(`${(await api.file('w1', id, 'README.md')).work} `).toBe(line!.files[0]!.mark!.replace(/[^ ]*$/, ''));
    const staged = await collect<JobLine>(api.run('w1', id, { op: 'stage', paths: ['README.md'] }));
    expect([staged[0]!.type, staged.at(-1)]).toEqual(['start', expect.objectContaining({ type: 'end', ok: true })]);
    const amended = await collect<JobLine>(api.run('w1', id, { op: 'commit', message: 'S3-1 rifatto', amend: true }));
    expect(amended.at(-1)).toMatchObject({ ok: true });
    expect(await api.replaced('w1', id, 'refs/heads/feature/S3-1-prova')).toMatchObject({ commits: [{ subject: 'S3-1 prova' }], added: [{ subject: 'S3-1 rifatto' }], destination: 'origin/feature/S3-1-prova' });
    expect(await api.jobs('w1')).toEqual([expect.objectContaining({ kind: 'commit', outcome: expect.objectContaining({ ok: true }) })]);
    expect(await api.cancel('nessuno')).toEqual({ cancelled: false });
  });

  it('un branch mai inviato si pubblica dove dice il pulsante, anche se il remoto non si chiama origin', async () => {
    const other = await makeRepo({ remote: true, branch: 'develop' });
    other.git('remote', 'rename', 'origin', 'azienda');
    other.git('switch', '-c', 'feature/S3-5');
    const sha = other.commit('S3-5 prova');
    const mine = workspace('w5', { roots: [], extra: [other.path] });
    await api.saveWorkspaces([ws, mine]);
    const id = (await api.repos('w5'))[0]!.id;
    const button = async () => pushState((await collect(api.status('w5', [id])))[0]!, (await api.branches('w5', id)).find((b) => b.ref === 'refs/heads/feature/S3-5'), await api.replaced('w5', id, 'refs/heads/feature/S3-5').catch(() => null));
    const push = await button();
    expect(push).toMatchObject({ kind: 'publish', why: null, destination: 'azienda/feature/S3-5' });
    const end = (await collect<JobLine>(api.run('w5', id, { op: 'push', ref: 'refs/heads/feature/S3-5', sha, destination: push.destination!, warning: push.warning! }))).at(-1);
    expect(end).toMatchObject({ ok: true });
    expect(other.git('--git-dir', other.remote!, 'rev-parse', 'refs/heads/feature/S3-5').trim()).toBe(sha);
    // Con più remoti e nessuno che si chiama origin il server non sceglie: il pulsante lo dice prima.
    other.git('branch', '--unset-upstream');
    other.git('remote', 'add', 'secondo', other.remote!);
    expect((await button()).why).toContain('più remoti');
    await api.saveWorkspaces([ws]);
  }, 20_000);

  it('azioni di gruppo: anteprima ed esecuzione', async () => {
    const id = await idOf(jdbc);
    const rows = await api.groupPreview('w1', 'fetch', [{ repo: id, ref: null, sha: null }]);
    expect(rows).toEqual([expect.objectContaining({ target: expect.objectContaining({ repo: id }), skip: null })]);
    const lines = await collect<GroupLine>(api.groupRun('w1', 'fetch', rows.map((r) => r.target)));
    expect(lines[0]).toMatchObject({ type: 'start' });
    expect((lines[1] as GroupResult)).toMatchObject({ ok: true, target: { repo: id } });
  });

  it('eventi: arrivano, e annullare chiude la connessione', async () => {
    const stop = new AbortController();
    const seen: ServerEvent[] = [];
    const reading = (async () => { for await (const event of api.events(stop.signal)) { seen.push(event); if (event.type === 'workspaces') stop.abort(); } })();
    await vi.waitFor(() => expect(server.windows()).toBe(1));
    await api.saveWorkspaces([ws]);
    await expect(reading).rejects.toBeDefined();
    expect(seen.map((e) => e.type)).toContain('workspaces');
    await vi.waitFor(() => expect(server.windows()).toBe(0));
  });

  it('una finestra si annuncia e saluta', async () => {
    await api.presence('prova', true);
    expect(server.windows()).toBe(1);
    await api.presence('prova', false);
    expect(server.windows()).toBe(0);
  });

  it('sceglie una cartella con la finestra di sistema', async () => {
    expect(await api.canChooseFolder()).toBe(true);
    expect(await api.chooseFolder()).toBe('/progetti/à b');
    chosen = null;
    expect(await api.chooseFolder()).toBeNull();
  });

  it('propone i workspace di una cartella', async () => {
    expect(await api.propose(core.path)).toEqual([]);
  });

  it('ogni metodo è stato provato', () => {
    const routes = Object.getOwnPropertyNames(Api.prototype).filter((name) => !NOT_ROUTES.includes(name));
    expect([...used].sort()).toEqual(routes.sort());
  });
});

// Le stesse attese per il server e per quello finto: così i test dei componenti non si appoggiano a un comportamento inventato.
describe.each(['vero', 'finto'])('comportamenti condivisi: server %s', (kind) => {
  let subject: Api | FakeApi;
  let id: string;
  const ws = workspace('c1', { roots: [] });

  beforeAll(async () => {
    if (kind === 'vero') {
      subject = api;
      ws.extra = [core.path];
      await api.saveWorkspaces([ws]);
      id = (await api.repos('c1'))[0]!.id;
    } else {
      const fake = new FakeApi();
      ws.extra = ['/progetti/w1/a'];
      fake.add(structuredClone(ws), [fakeRepo('a')]);
      fake.knownRefs = ['refs/remotes/origin/develop'];
      fake.errors.set('propose', new ApiError('La cartella non si può leggere', 400, 'invalid'));
      subject = fake;
      id = 'a';
    }
  });

  it('un repository o un workspace sconosciuto dà 404', async () => {
    expect(await failure(collect(subject.status('c1', ['0123456789abcdef'])))).toEqual({ status: 404, code: undefined });
    expect(await failure(subject.log('c1', '0123456789abcdef'))).toEqual({ status: 404, code: undefined });
    expect(await failure(subject.repos('nessuno'))).toEqual({ status: 404, code: undefined });
    expect(await failure(collect(subject.status('nessuno')))).toEqual({ status: 404, code: undefined });
  });

  it('una configurazione non valida dà 400 e non si salva', async () => {
    for (const wrong of [[ws, ws], [{ ...ws, ticketPattern: '[' }], [{ ...ws, autoFetchMinutes: 0 }]]) {
      expect(await failure(subject.saveWorkspaces(wrong))).toEqual({ status: 400, code: 'invalid' });
    }
    expect(await subject.workspaces()).toEqual([ws]);
  });

  it('un salvataggio avvisa anche la finestra che lo ha fatto', async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    const reading = (async () => { for await (const event of subject.events(stop.signal)) seen.push(event.type); })().catch(() => {});
    await vi.waitFor(() => expect(seen).toEqual(['alive']));
    await subject.saveWorkspaces([ws]);
    await vi.waitFor(() => expect(seen).toContain('workspaces'));
    stop.abort();
    await reading;
  });

  it('un riferimento che non esiste e una cartella illeggibile danno 400', async () => {
    expect(await failure(subject.log('c1', id, { ref: 'refs/remotes/origin/inesistente' }))).toEqual({ status: 400, code: 'invalid' });
    expect((await subject.log('c1', id, { ref: 'refs/remotes/origin/develop' })).more).toBe(false);
    expect(await failure(subject.propose('/cartella/che/non/esiste'))).toEqual({ status: 400, code: 'invalid' });
  });

  it('la scelta manuale del branch di integrazione vale solo se il branch esiste', async () => {
    const [info] = await subject.repos('c1');
    const read = async (ref: string) => {
      await subject.saveWorkspaces([{ ...ws, integration: { [info!.path]: ref } }]);
      return (await collect(subject.status('c1', [id])))[0]!.integration;
    };
    expect(await read('refs/remotes/origin/inesistente')).toBe('refs/remotes/origin/develop');
    expect(await read('refs/remotes/origin/develop')).toBe('refs/remotes/origin/develop');
  });

  it('un\'azione di gruppo con un repository o un branch che non vale è rifiutata tutta', async () => {
    const good = { repo: id, ref: null, sha: null };
    expect(await failure(subject.groupPreview('c1', 'push', [good, { ...good, repo: '0123456789abcdef' }]))).toEqual({ status: 400, code: 'invalid' });
    expect(await failure(subject.groupPreview('c1', 'push', [{ ...good, ref: 'refs/remotes/origin/x' }]))).toEqual({ status: 400, code: 'invalid' });
    expect(await failure(collect(subject.groupRun('c1', 'push', [])))).toEqual({ status: 400, code: 'invalid' });
    const sha = 'a'.repeat(40);
    expect(await failure(collect(subject.groupRun('c1', 'push', [{ repo: id, ref: 'refs/heads/develop', sha }])))).toEqual({ status: 400, code: 'invalid' });
  });

  it('l\'anteprima rimanda i bersagli completi, gli esiti li ripetono uguali; un lavoro in corso si ritrova e si annulla', async () => {
    if (subject instanceof FakeApi) {
      subject.groupRows = [groupRow(id, 'feature/C1-1')];
      subject.hold(`result:${id}`);
    } else {
      core.git('switch', '-c', 'feature/C1-1', 'develop');
      core.git('push', '-u', 'origin', 'HEAD');
      core.commit('C1-1 da inviare');
      // Un hook lento tiene in corso il push finché non si annulla.
      core.write('.git/hooks/pre-push', '#!/bin/sh\nsleep 30\n');
      core.git('config', 'core.hooksPath', '.git/hooks');
      chmodSync(join(core.path, '.git/hooks/pre-push'), 0o755);
    }
    const rows = await subject.groupPreview('c1', 'push', [{ repo: id, ref: 'refs/heads/feature/C1-1', sha: null }]);
    expect(rows).toEqual([{ target: { repo: id, ref: 'refs/heads/feature/C1-1', sha: expect.any(String), destination: 'origin/feature/C1-1', warning: null }, commits: 1, selected: true, skip: null, warning: null, destination: 'origin/feature/C1-1' }]);
    const lines: GroupLine[] = [];
    const running = (async () => { for await (const line of subject.groupRun('c1', 'push', [rows[0]!.target])) lines.push(line); })();
    await vi.waitFor(() => expect(lines).toEqual([{ type: 'start', job: expect.any(String) }]));
    const { job } = lines[0] as { job: string };
    const known = { id: job, kind: 'group-push', repos: [id], started: expect.any(Number), targets: [rows[0]!.target] };
    expect(await subject.jobs('c1')).toEqual([{ ...known, results: [] }]);
    expect(await subject.cancel(job)).toEqual({ cancelled: true });
    await running;
    expect(lines[1]).toMatchObject({ target: rows[0]!.target, ok: false, code: 'cancelled' });
    // Finita, resta nell'elenco con gli stessi esiti: chi ha ricaricato la pagina li trova lì. Annullarla non ha più effetto.
    expect(await subject.jobs('c1')).toEqual([{ ...known, results: [lines[1]], ended: expect.any(Number), stopping: expect.any(Number) }]);
    expect(await subject.cancel(job)).toEqual({ cancelled: false });
  });

  it('un\'operazione in corso si ritrova con il suo output e si annulla; finita, ne resta l\'esito. Di quelle sull\'indice no', async () => {
    if (subject instanceof FakeApi) {
      subject.jobList = [];
      subject.ends.set('commit', { output: 'controllo i file\n' });
      subject.hold('end:commit');
    } else {
      core.write('.git/hooks/pre-commit', '#!/bin/sh\necho "controllo i file"\nsleep 30\n');
      chmodSync(join(core.path, '.git/hooks/pre-commit'), 0o755);
      core.write('nuovo.txt', 'x\n');
    }
    const before = (await subject.jobs('c1')).length;
    expect(await collect<JobLine>(subject.run('c1', id, { op: 'stage', paths: ['nuovo.txt'] }))).toEqual([{ type: 'start', job: expect.any(String) }, { type: 'end', ok: true, message: expect.any(String) }]);
    expect((await subject.jobs('c1')).length).toBe(before);
    const lines: JobLine[] = [];
    const running = (async () => { for await (const line of subject.run('c1', id, { op: 'commit', message: 'x', amend: false })) lines.push(line); })();
    await vi.waitFor(() => expect(lines).toEqual([{ type: 'start', job: expect.any(String) }, { type: 'output', text: 'controllo i file\n' }]));
    const { job } = lines[0] as { job: string };
    const found = async () => (await subject.jobs('c1')).find((j) => j.id === job);
    expect(await found()).toEqual({ id: job, kind: 'commit', repos: [id], started: expect.any(Number), output: expect.stringContaining('controllo i file') });
    expect(await subject.cancel(job)).toEqual({ cancelled: true });
    await running;
    const { type, ...outcome } = lines.at(-1) as Extract<JobLine, { type: 'end' }>;
    expect([type, outcome]).toEqual(['end', { ok: false, code: 'cancelled', message: 'Operazione annullata' }]);
    expect(await found()).toEqual({ id: job, kind: 'commit', repos: [id], started: expect.any(Number), ended: expect.any(Number), stopping: expect.any(Number), output: expect.stringContaining('controllo i file'), outcome });
  }, 20_000);

  it('due finestre che scrivono bozze a turno non se le cancellano', async () => {
    const draft = (text: string, at: number) => ({ text, at, amend: null });
    await subject.saveUi({ drafts: { [id]: { a: draft('di a', 1) } } });
    await subject.saveUi({ drafts: { [id]: { b: draft('di b', 2) } } });
    await subject.saveUi({ workspaces: { c1: { tabs: ['z'] } } });
    await subject.saveUi({ drafts: { [id]: { a: { gone: 99 } } } });
    const saved = await subject.saveUi({ drafts: { [id]: { a: draft('di a, ancora', 3) } } });
    expect(saved['drafts']).toEqual({ [id]: { a: draft('di a, ancora', 3), b: draft('di b', 2) } });
    await subject.saveUi({ drafts: { [id]: { a: { gone: 3 }, b: { gone: 2 } } } });
    expect((await subject.ui())['drafts']).toEqual({});
  });

  it('lo stato dell\'interfaccia si unisce un workspace alla volta', async () => {
    await subject.saveUi({ active: 'c1', workspaces: { c1: { tabs: ['a'], query: 'x' } } });
    await subject.saveUi({ workspaces: { c1: { tabs: ['b'] }, c2: { tabs: [] } } });
    expect(await subject.ui()).toMatchObject({ active: 'c1', workspaces: { c1: { tabs: ['b'] }, c2: { tabs: [] } } });
    expect(((await subject.ui())['workspaces'] as Record<string, unknown>)['c1']).toEqual({ tabs: ['b'] });
  });
});
