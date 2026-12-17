import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCommit, readDiff, readLogState } from '../server/git/read';
import { git } from '../server/git/run';
import { startServer } from '../server/http/server';
import type { LogPage, RepoInfo } from '../shared/api';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

afterAll(cleanupFixtures);

describe('dettagli di un commit', () => {
  it('autore, chi ha registrato il commit, date, genitori e riferimenti', async () => {
    const repo = await makeRepo();
    const parent = repo.git('rev-parse', 'HEAD').trim();
    repo.write('a.txt', 'uno\n');
    repo.git('add', '-A');
    repo.git('-c', 'user.name=Chi Registra', '-c', 'user.email=registra@example.com', 'commit', '-q', '--author=Ànna <anna@example.com>', '--date=2026-01-02T03:04:05+01:00', '-m', 'titolo\n\ncorpo\nsu due righe\n');
    repo.git('tag', '-a', 'v1', '-m', 'versione');
    const sha = repo.git('rev-parse', 'HEAD').trim();
    const commit = await readCommit(repo.path, sha);
    expect(commit).toMatchObject({
      sha, parents: [parent], body: 'titolo\n\ncorpo\nsu due righe', refs: ['HEAD', 'refs/heads/main', 'refs/tags/v1'],
      author: { name: 'Ànna', email: 'anna@example.com', date: Date.parse('2026-01-02T03:04:05+01:00') / 1000 },
      committer: { name: 'Chi Registra', email: 'registra@example.com' },
    });
    expect(commit.committer.date).toBeGreaterThan(commit.author.date);
  });

  it('righe aggiunte e tolte di ogni file, anche rinominato, con spazi o binario', async () => {
    const repo = await makeRepo();
    const long = 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\ndi una rinomina\n';
    repo.commit('prima', { 'vecchio nome.txt': long, 'via.txt': 'x\ny\n', 'cambia.txt': '1\n2\n3\n' });
    repo.git('mv', 'vecchio nome.txt', 'nuovo\tnome.txt');
    repo.git('rm', '-q', 'via.txt');
    repo.write('nuovo\tnome.txt', `${long}in più\n`);
    repo.write('cambia.txt', '1\ndue\n3\n4\n');
    writeFileSync(join(repo.path, 'dati.bin'), Buffer.from([0, 1, 2]));
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'dopo');
    const { files } = await readCommit(repo.path, repo.git('rev-parse', 'HEAD').trim());
    expect(Object.fromEntries(files.map(({ path, ...file }) => [path, file]))).toEqual({
      'cambia.txt': { code: 'M', added: 2, removed: 1 },
      'dati.bin': { code: 'A', added: null, removed: null },
      'nuovo\tnome.txt': { code: 'R', old: 'vecchio nome.txt', added: 1, removed: 0 },
      'via.txt': { code: 'D', added: 0, removed: 2 },
    });
  });

  it('un commit vuoto non ha file', async () => {
    const repo = await makeRepo();
    repo.git('commit', '-q', '--allow-empty', '-m', 'vuoto');
    expect((await readCommit(repo.path, repo.git('rev-parse', 'HEAD').trim())).files).toEqual([]);
  });
});

describe('differenze molto grandi', () => {
  const total = (view: { hunks: { lines: string[] }[] }) => view.hunks.reduce((sum, h) => sum + h.lines.length, 0);

  it('un file nuovo di 8.000 righe si vede tutto, tracciato o no', async () => {
    const repo = await makeRepo();
    repo.write('nuovo.java', Array.from({ length: 8_000 }, (_, n) => `    private final String campo${n} = valore(${n}, "testo");\n`).join(''));
    const untracked = await readDiff(repo.path, { staged: false }, { path: 'nuovo.java' });
    repo.git('add', '-A');
    const staged = await readDiff(repo.path, { staged: true }, { path: 'nuovo.java' });
    for (const view of [untracked, staged]) expect([view.truncated, view.hunkable, total(view)]).toEqual([false, true, 8_000]);
  });

  it.each([['50.000 righe', 'riga\n', 60_000, 50_000], ['2.000.000 di caratteri', `${'x'.repeat(99)}\n`, 30_000, 2_000_000 / 101]])('oltre %s si vede la prima parte, e i blocchi non si possono usare', async (_, line, count, most) => {
    const repo = await makeRepo();
    repo.write('a.txt', 'prima\n');
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'a');
    repo.write('a.txt', `prima\n${line.repeat(count)}`);
    const changed = await readDiff(repo.path, { staged: false }, { path: 'a.txt' });
    repo.write('b.txt', line.repeat(count));
    const untracked = await readDiff(repo.path, { staged: false }, { path: 'b.txt' });
    for (const view of [changed, untracked]) {
      expect([view.truncated, view.hunkable, view.binary, view.hunks.length]).toEqual([true, false, false, 1]);
      expect(total(view)).toBeLessThanOrEqual(most + 1);
      expect(total(view)).toBeGreaterThan(most * 0.98);
      // Si taglia tra una riga e l'altra.
      expect(view.hunks[0]!.lines.at(-1)).toBe(`+${line.trimEnd()}`);
    }
  });

  it('di un output enorme git si ferma appena basta: il resto non occupa memoria', async () => {
    const repo = await makeRepo();
    repo.write('enorme.txt', 'riga di prova\n'.repeat(4_000_000)); // 56 MB
    repo.git('add', '-A');
    const raw = await git(repo.path, ['diff', '--cached'], { raw: true, maxBytes: 1_000_000 });
    expect(raw.length).toBeGreaterThanOrEqual(1_000_000);
    expect(raw.length).toBeLessThan(2_000_000);
    // Chi non mette un limite riceve tutto.
    expect((await git(repo.path, ['diff', '--cached'], { raw: true })).length).toBeGreaterThan(56_000_000);
    const view = await readDiff(repo.path, { staged: true }, { path: 'enorme.txt' });
    expect([view.truncated, view.hunkable, total(view)]).toEqual([true, false, 50_000]);
  });

  it('di una riga sola più lunga del limite si vede l\'inizio', async () => {
    const repo = await makeRepo();
    repo.write('unica.js', 'è'.repeat(5_000_000));
    const view = await readDiff(repo.path, { staged: false }, { path: 'unica.js' });
    expect([view.truncated, total(view)]).toEqual([true, 1]);
    expect(view.hunks[0]!.lines[0]).toMatch(/^\+è{1900000,2000000}$/);
  });
});

describe('versione del grafo', () => {
  it('cambia con branch, tag e HEAD, non con i file', async () => {
    const repo = await makeRepo();
    const seen = [(await readLogState(repo.path)).version];
    const step = async (changes: boolean, ...args: string[]) => {
      if (args.length) repo.git(...args);
      const { version } = await readLogState(repo.path);
      expect(seen.includes(version), args.join(' ')).toBe(!changes);
      seen.push(version);
    };
    repo.write('nuovo.txt', 'x');
    await step(false);
    await step(true, 'branch', 'altro');
    await step(true, 'switch', '-q', 'altro');
    await step(true, 'switch', '-q', '--detach');
    await step(true, 'tag', 'v1');
    await step(true, 'commit', '-q', '--allow-empty', '-m', 'staccato');
  });

  it('un repository senza commit ha una versione, e cambia con il primo', async () => {
    const repo = await makeRepo({ empty: true });
    const before = await readLogState(repo.path);
    expect(before.shallow).toBe(false);
    repo.commit('primo');
    expect((await readLogState(repo.path)).version).not.toBe(before.version);
  });

  it('elenca i branch locali e remoti, dal più recente, senza tag e senza HEAD del remoto', async () => {
    const repo = await makeRepo({ remote: true });
    repo.git('push', '-q', '-u', 'origin', 'main');
    repo.git('remote', 'set-head', 'origin', 'main');
    repo.git('switch', '-q', '-c', 'nuovo');
    repo.git('-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'dopo', '--date=2030-01-01T00:00:00Z');
    repo.git('tag', 'v1');
    const { refs } = await readLogState(repo.path);
    expect([...refs].sort()).toEqual(['refs/heads/main', 'refs/heads/nuovo', 'refs/remotes/origin/main']);
  });

  it('un clone parziale lo dice, e completarlo cambia la versione', async () => {
    const repo = await makeRepo({ remote: true });
    repo.commit('uno'); repo.commit('due');
    repo.git('push', '-q', 'origin', 'main');
    const clone = join(repo.path, '..', 'parziale');
    repo.git('clone', '-q', '--depth', '1', `file://${repo.remote}`, clone);
    const before = await readLogState(clone);
    expect(before.shallow).toBe(true);
    repo.git('-C', clone, 'fetch', '-q', '--unshallow');
    const after = await readLogState(clone);
    expect(after.shallow).toBe(false);
    expect(after.version).not.toBe(before.version);
  });
});

describe('/api/log', () => {
  let server: Awaited<ReturnType<typeof startServer>>;
  let client: Api;
  let repo: TestRepo;
  let query: string;

  beforeAll(async () => {
    repo = await makeRepo();
    for (let n = 1; n <= 4; n++) repo.commit(`c${n}`);
    server = await startServer({ port: 0, webDir: repo.path });
    client = await api(server);
    const ws = { id: 'w1', name: 'w1', roots: [], excluded: [], extra: [repo.path], order: [], favorites: [], ticketPattern: 'x', integration: {}, done: {}, autoFetchMinutes: null };
    await client.put('/api/workspaces', [ws]);
    query = `ws=w1&repo=${((await client.get('/api/repos?ws=w1')).body as RepoInfo[])[0]!.id}`;
  });
  afterAll(() => server.close());

  const log = async (more = ''): Promise<LogPage> => (await client.get(`/api/log?${query}${more}`)).body;

  it('limit decide quanti commit, entro un massimo', async () => {
    const page = await log('&limit=2');
    expect([page.commits.map((c) => c.subject), page.more]).toEqual([['c4', 'c3'], true]);
    expect((await log('&limit=50')).commits).toHaveLength(5);
    for (const limit of ['0', '-1', 'x', '1.5', '999999999']) expect((await client.get(`/api/log?${query}&limit=${limit}`)).status, limit).toBe(400);
  });

  it('a chi conosce già la versione dice che non è cambiato nulla', async () => {
    const page = await log();
    expect(page).toMatchObject({ shallow: false, more: false, refs: ['refs/heads/main'] });
    expect((await log('&skip=1')).refs).toBeUndefined();
    expect(page.unchanged).toBeUndefined();
    expect(page.trunk).toBeNull();
    expect(await log(`&known=${page.version}`)).toEqual({ version: page.version, shallow: false, unchanged: true, commits: [], more: false });
    repo.commit('c5');
    const next = await log(`&known=${page.version}`);
    expect([next.unchanged, next.commits[0]!.subject]).toEqual([undefined, 'c5']);
  });

  it('dice da quale commit comincia il branch di integrazione, anche in un grafo che non ne contiene la punta', async () => {
    const work = await makeRepo({ remote: true, branch: 'develop' });
    const tip = (ref: string) => work.git('rev-parse', ref).trim();
    work.commit('d1'); work.commit('d2');
    const base = tip('HEAD');
    work.git('switch', '-q', '-c', 'feature'); work.commit('f1');
    work.git('switch', '-q', 'develop'); work.commit('d3');
    work.git('merge', '-q', '--no-ff', '-m', 'm', 'feature');
    work.git('push', '-q', 'origin', 'develop', 'feature');
    work.git('switch', '-q', '--orphan', 'solo'); work.commit('altro');
    work.git('switch', '-q', 'develop'); work.commit('non inviato');
    await client.put('/api/workspaces', [{ id: 'w2', name: 'w2', roots: [], excluded: [], extra: [work.path], order: [], favorites: [], ticketPattern: 'x', integration: {}, done: {}, autoFetchMinutes: null }]);
    const id = ((await client.get('/api/repos?ws=w2')).body as RepoInfo[])[0]!.id;
    const ask = async (more = ''): Promise<LogPage> => (await client.get(`/api/log?ws=w2&repo=${id}${more}`)).body;
    expect((await ask()).trunk).toBe(tip('origin/develop'));
    expect((await ask('&ref=refs/heads/develop')).trunk).toBe(tip('origin/develop'));
    expect((await ask('&ref=refs/heads/feature')).trunk).toBe(base);
    expect((await ask('&ref=refs/heads/solo')).trunk).toBeNull();
    expect((await ask('&skip=1')).trunk).toBeUndefined();
    // Cambiare il branch di integrazione cambia i colori, quindi il grafo va riletto.
    const before = await ask();
    const ws = { id: 'w2', name: 'w2', roots: [], excluded: [], extra: [work.path], order: [], favorites: [], ticketPattern: 'x', integration: { [work.path]: 'refs/remotes/origin/feature' }, done: {}, autoFetchMinutes: null };
    await client.put('/api/workspaces', [ws]);
    const after = await ask(`&known=${before.version}`);
    expect([after.unchanged, after.trunk]).toEqual([undefined, tip('origin/feature')]);
  });
});
