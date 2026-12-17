import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCommit, readLogState } from '../server/git/read';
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
    expect(await log(`&known=${page.version}`)).toEqual({ version: page.version, shallow: false, unchanged: true, commits: [], more: false });
    repo.commit('c5');
    const next = await log(`&known=${page.version}`);
    expect([next.unchanged, next.commits[0]!.subject]).toEqual([undefined, 'c5']);
  });
});
