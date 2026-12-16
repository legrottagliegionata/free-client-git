import { execFileSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, RepoStatus, Workspace } from '../shared/api';
import { startServer } from '../server/http/server';
import { configDir, saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

type Running = Awaited<ReturnType<typeof startServer>>;
const IS_WINDOWS = process.platform === 'win32';
const JSON_HEADERS = { 'content-type': 'application/json' };

let base: string;
let webDir: string;
let server: Running;
let client: Api;
let ws: Workspace;
const open: Running[] = [];

function workspace(repos: TestRepo[], over: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: repos.map((r) => r.path), order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

async function start(dir = webDir): Promise<Running> {
  const running = await startServer({ port: 0, webDir: dir });
  open.push(running);
  return running;
}

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condizione non raggiunta in tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
};

let repoA: TestRepo;
let repoB: TestRepo;

beforeAll(async () => {
  repoA = await makeRepo({ remote: true }); // prepara anche l'ambiente isolato (GITWORKSPACES_HOME)
  repoB = await makeRepo();
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-http-')));
  webDir = join(base, 'web');
  mkdirSync(webDir);
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>prova</title>');
  writeFileSync(join(webDir, 'app.js'), 'console.log(1)');
  writeFileSync(join(base, 'segreto.txt'), 'SEGRETO');
  ws = workspace([repoA, repoB]);
  await saveWorkspaces([ws]);
  server = await start();
  client = await api(server);
});

afterEach(() => { vi.useRealTimers(); });

afterAll(async () => {
  await Promise.all(open.map((s) => s.close()));
  rmSync(base, { recursive: true, force: true });
  cleanupFixtures();
});

describe('protezione', () => {
  it('senza token ogni percorso di /api risponde 401', async () => {
    for (const path of ['/api/ping', '/api/workspaces', '/api/repos?ws=w1', '/api/eventi-che-non-esistono']) {
      expect((await client.raw({ path, token: false })).status, path).toBe(401);
    }
    expect((await client.raw({ path: '/api/ping', token: false, headers: { 'x-gitworkspaces-token': 'a'.repeat(64) } })).status).toBe(401);
    expect((await client.get('/api/ping')).status).toBe(200);
  });

  it('un Origin estraneo dà 403, uno locale passa', async () => {
    const evil = await client.raw({ path: '/api/ping', headers: { origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { origin: `http://evil.example:${server.port}` } })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { origin: 'null' } })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { origin: `http://localhost:${server.port}` } })).status).toBe(200);
  });

  it('un Host estraneo dà 403, anche sui file statici', async () => {
    expect((await client.raw({ path: '/api/ping', headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { host: `evil.example:${server.port}` } })).status).toBe(403);
    expect((await client.raw({ path: '/', headers: { host: 'evil.example' }, token: false })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { host: `localhost:${server.port}` } })).status).toBe(200);
  });

  it('un POST senza Content-Type application/json dà 415', async () => {
    const reply = await client.raw({ method: 'POST', path: '/api/workspaces/propose', body: '{"folder":"/"}' });
    expect(reply.status).toBe(415);
    const text = await client.raw({ method: 'POST', path: '/api/workspaces/propose', body: '{}', headers: { 'content-type': 'text/plain' } });
    expect(text.status).toBe(415);
  });

  it('un corpo oltre 1 MB dà 413 e il server continua a rispondere', async () => {
    const big = JSON.stringify({ folder: 'x'.repeat(1024 * 1024 + 10) });
    expect((await client.raw({ method: 'POST', path: '/api/workspaces/propose', headers: JSON_HEADERS, body: big })).status).toBe(413);
    expect((await client.raw({ method: 'PUT', path: '/api/ui', headers: JSON_HEADERS, body: JSON.stringify({ a: 'x'.repeat(256 * 1024) }) })).status).toBe(413);
    expect((await client.get('/api/ping')).status).toBe(200);
  });

  it('un JSON malformato dà 400', async () => {
    const reply = await client.raw({ method: 'PUT', path: '/api/ui', headers: JSON_HEADERS, body: '{ no' });
    expect(reply.status).toBe(400);
  });

  it('un repository o un workspace sconosciuto dà 404', async () => {
    expect((await client.get('/api/branches?ws=w1&repo=0123456789abcdef')).status).toBe(404);
    expect((await client.get('/api/log?ws=w1&repo=../../etc')).status).toBe(404);
    expect((await client.get('/api/repos?ws=nessuno')).status).toBe(404);
  });

  it('valori pericolosi dei parametri danno 400', async () => {
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    const q = `ws=w1&repo=${repos[0]!.id}`;
    expect((await client.get(`/api/commit?${q}&sha=--output=x`)).status).toBe(400);
    expect((await client.get(`/api/diff?${q}&sha=--output=x&path=a`)).status).toBe(400);
    expect((await client.get(`/api/commit?${q}&sha=abc`)).status).toBe(400);
    expect((await client.get(`/api/log?${q}&ref=--all`)).status).toBe(400);
    expect((await client.get(`/api/log?${q}&ref=refs/heads/inesistente`)).status).toBe(400);
    expect((await client.get(`/api/log?${q}&skip=-1`)).status).toBe(400);
    expect((await client.get(`/api/log?${q}&skip=1.5`)).status).toBe(400);
    expect((await client.get(`/api/diff?${q}&path=a`)).status).toBe(400);
    expect((await client.get(`/api/diff?${q}&staged=forse&path=a`)).status).toBe(400);
  });

  it('il codice di sessione vale una volta sola', async () => {
    const code = server.newCode();
    const first = await client.raw({ method: 'POST', path: '/api/session', headers: JSON_HEADERS, body: JSON.stringify({ code }), token: false });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ token: client.token });
    const second = await client.raw({ method: 'POST', path: '/api/session', headers: JSON_HEADERS, body: JSON.stringify({ code }), token: false });
    expect(second.status).toBe(401);
    expect(second.body).toEqual({ error: expect.any(String) });
    const wrong = await client.raw({ method: 'POST', path: '/api/session', headers: JSON_HEADERS, body: JSON.stringify({ code: 'x' }), token: false });
    expect(wrong.status).toBe(401);
  });

  it('il codice di sessione scade dopo 60 secondi', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const code = server.newCode();
    vi.setSystemTime(Date.now() + 61_000);
    const reply = await client.raw({ method: 'POST', path: '/api/session', headers: JSON_HEADERS, body: JSON.stringify({ code }), token: false });
    expect(reply.status).toBe(401);
  });

  it('nessuna risposta porta Access-Control-Allow-Origin', async () => {
    const replies = [
      await client.get('/api/ping'),
      await client.raw({ path: '/api/ping', headers: { origin: 'https://evil.example' } }),
      await client.raw({ path: '/api/ping', token: false }),
      await client.raw({ method: 'OPTIONS', path: '/api/ping', headers: { origin: `http://localhost:${server.port}`, 'access-control-request-method': 'GET' } }),
      await client.raw({ path: '/', token: false }),
    ];
    for (const r of replies) {
      expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    }
    expect(replies[0]!.headers['content-security-policy']).toContain("default-src 'none'");
    expect(replies[0]!.headers['x-content-type-options']).toBe('nosniff');
  });

  it.skipIf(IS_WINDOWS)('il file del token ha permessi 600 nella cartella 700', () => {
    expect(statSync(join(configDir(), 'token')).mode & 0o777).toBe(0o600);
    expect(statSync(configDir()).mode & 0o777).toBe(0o700);
  });

  it('il token resta lo stesso al riavvio e un file malformato si rigenera', async () => {
    const file = join(configDir(), 'token');
    const before = readFileSync(file, 'utf8').trim();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(before).toBe(client.token);
    const second = await start();
    expect((await api(second)).token).toBe(before);
    await second.close();

    writeFileSync(file, 'rotto');
    const third = await start();
    const fresh = (await api(third)).token;
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe(before);
    expect(readFileSync(file, 'utf8').trim()).toBe(fresh);
    if (!IS_WINDOWS) expect(statSync(file).mode & 0o777).toBe(0o600);
    await third.close();
    // Gli altri test usano il primo server, con il vecchio token: lo riallineiamo.
    writeFileSync(file, `${before}\n`);
  });

  it('ascolta solo su 127.0.0.1', async () => {
    const attempt = (host: string) => new Promise<'connesso' | 'rifiutato'>((ok) => {
      const socket = connect({ host, port: server.port }, () => { socket.destroy(); ok('connesso'); });
      socket.on('error', () => ok('rifiutato'));
    });
    expect(await attempt('127.0.0.1')).toBe('connesso');
    expect(await attempt('::1')).toBe('rifiutato');
    const external = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (external) expect(await attempt(external.address)).toBe('rifiutato');
  });

  it('non esce dalla cartella dell\'interfaccia', async () => {
    for (const path of ['/../segreto.txt', '/%2e%2e/segreto.txt', '/..%2fsegreto.txt', '/%2e%2e%2fsegreto.txt', '/app.js/../../segreto.txt', '//segreto.txt']) {
      const reply = await client.raw({ path, token: false });
      expect(JSON.stringify(reply.body), path).not.toContain('SEGRETO');
    }
    expect((await client.raw({ path: '/app.js', token: false })).body).toBe('console.log(1)');
    expect((await client.raw({ path: '/', token: false })).body).toContain('<title>prova</title>');
  });

  it('senza index.html la pagina iniziale spiega cosa manca', async () => {
    const empty = join(base, 'vuota');
    mkdirSync(empty);
    const bare = await start(empty);
    const reply = await (await api(bare)).raw({ path: '/', token: false });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('non è stata compilata');
  });

  it('le richieste di scrittura non ancora previste non esistono', async () => {
    expect((await client.post('/api/run', {})).status).toBe(404);
    expect((await client.post('/api/cancel', {})).status).toBe(404);
    expect((await client.post('/api/group/run', {})).status).toBe(404);
    expect((await client.get('/api/replaced?ws=w1')).status).toBe(404);
    expect((await client.post('/api/ping', {})).status).toBe(405);
  });
});

describe('letture', () => {
  it('ping, elenco dei repository e del workspace', async () => {
    expect((await client.get('/api/ping')).body).toEqual({ app: 'gitworkspaces' });
    expect((await client.get('/api/workspaces')).body).toEqual([ws]);
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    expect(repos.map((r) => r.path).sort()).toEqual([repoA.path, repoB.path].sort());
  });

  it('branch, log, commit e diff passano dagli identificativi', async () => {
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    const id = repos.find((r) => r.path === repoA.path)!.id;
    const q = `ws=w1&repo=${id}`;
    const sha = repoA.commit('seconda', { 'a.txt': 'uno\n' });

    const branches = (await client.get(`/api/branches?${q}`)).body;
    expect(branches).toEqual([expect.objectContaining({ ref: 'refs/heads/main', sha })]);

    const log = (await client.get(`/api/log?${q}&ref=refs/heads/main&skip=1`)).body;
    expect(log.commits.map((c: { subject: string }) => c.subject)).toEqual(['iniziale']);
    expect((await client.get(`/api/log?${q}`)).body.commits[0].sha).toBe(sha);

    const commit = (await client.get(`/api/commit?${q}&sha=${sha}`)).body;
    expect(commit.files).toEqual([expect.objectContaining({ path: 'a.txt' })]);
    expect((await client.get(`/api/commit?${q}&sha=${'0'.repeat(40)}`)).status).toBe(404);

    const byCommit = (await client.get(`/api/diff?${q}&sha=${sha}&path=a.txt`)).body;
    expect(byCommit.hunks[0].lines).toContain('+uno');

    repoA.write('a.txt', 'uno\ndue\n');
    expect((await client.get(`/api/diff?${q}&staged=false&path=a.txt`)).body.hunks[0].lines).toContain('+due');
    expect((await client.get(`/api/diff?${q}&staged=true&path=a.txt`)).body.hunks).toEqual([]);
    repoA.git('checkout', '--', 'a.txt');
  });

  it('i ticket raggruppano i branch dei repository', async () => {
    repoB.git('branch', 'feature/ABC-1-prova');
    const tickets = (await client.get('/api/tickets?ws=w1')).body;
    expect(tickets).toContainEqual(expect.objectContaining({ code: 'ABC-1' }));
    repoB.git('branch', '-D', 'feature/ABC-1-prova');
  });

  it('PUT /api/workspaces salva e avvisa le finestre; un modello non valido è rifiutato', async () => {
    const events: any[] = [];
    const listening = client.lines('/api/events', undefined, (e) => { events.push(e); });
    void listening.catch(() => {});
    await until(() => events.length > 0);

    const renamed = { ...ws, name: 'altro nome' };
    const saved = await client.put('/api/workspaces', [renamed]);
    expect(saved.status).toBe(200);
    expect((await client.get('/api/workspaces')).body).toEqual([renamed]);
    await until(() => events.some((e) => e.type === 'workspaces'));

    const bad = await client.put('/api/workspaces', [{ ...ws, ticketPattern: '(' }]);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid');
    expect((await client.put('/api/workspaces', { non: 'un elenco' })).status).toBe(400);
    expect((await client.put('/api/workspaces', [{ id: 1 }])).status).toBe(400);
    expect((await client.put('/api/workspaces', [ws, ws])).status).toBe(400);
    expect((await client.get('/api/workspaces')).body).toEqual([renamed]);
    await client.put('/api/workspaces', [ws]);
  });

  it('propose elenca le cartelle con almeno due repository', async () => {
    const parent = join(base, 'cartelle');
    for (const name of ['uno', 'due']) {
      const dir = join(parent, 'gruppo', name);
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: dir });
    }
    const reply = await client.post('/api/workspaces/propose', { folder: parent });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual([expect.objectContaining({ name: 'gruppo' })]);
    expect((await client.post('/api/workspaces/propose', { folder: join(base, 'non-esiste') })).status).toBe(400);
    expect((await client.post('/api/workspaces/propose', {})).status).toBe(400);
  });

  it('ui sopravvive al riavvio del server', async () => {
    expect((await client.get('/api/ui')).body).toEqual({});
    const state = { tema: 'scuro', aperti: ['a', 'b'] };
    expect((await client.put('/api/ui', state)).status).toBe(200);
    expect((await client.put('/api/ui', [1])).status).toBe(400);
    const again = await start();
    expect((await (await api(again)).get('/api/ui')).body).toEqual(state);
    await again.close();
  });
});

describe('stato', () => {
  const stateOf = (repo: TestRepo, repos: RepoInfo[]) => repos.find((r) => r.path === repo.path)!;

  it('otherAhead e integrazione vengono dai riferimenti, senza git cherry', async () => {
    const repo = await makeRepo({ remote: true });
    await saveWorkspaces([workspace([repo], { id: 'w2' })]);
    repo.git('checkout', '-b', 'feature/x');
    repo.commit('lavoro');
    repo.git('push', '-u', 'origin', 'feature/x');
    repo.commit('altro lavoro');
    repo.git('checkout', 'main');
    const lines = await client.lines('/api/status?ws=w2');
    expect(lines).toEqual([expect.objectContaining({ branch: 'main', otherAhead: 1, hasRemote: true, integration: null })]);
    expect(lines[0].error).toBeUndefined();
    await saveWorkspaces([ws]);
  });

  it('un repository eliminato dal disco dà una riga con error, gli altri sono completi', async () => {
    const gone = await makeRepo();
    const kept = await makeRepo();
    await saveWorkspaces([workspace([gone, kept], { id: 'w3' })]);
    const repos = (await client.get('/api/repos?ws=w3')).body as RepoInfo[];
    rmSync(join(gone.path, '..'), { recursive: true, force: true });
    const lines = (await client.lines('/api/status?ws=w3')) as RepoStatus[];
    expect(lines).toHaveLength(2);
    const bad = lines.find((l) => l.id === stateOf(gone, repos).id)!;
    const good = lines.find((l) => l.id === stateOf(kept, repos).id)!;
    expect(bad.error).toEqual(expect.any(String));
    expect(good.error).toBeUndefined();
    expect(good.branch).toBe('main');
    await saveWorkspaces([ws]);
  });

  it('lo stato arriva a righe: con un repository lento la prima riga precede la fine', async () => {
    const slow = await makeRepo();
    const fast = await makeRepo();
    slow.commit('filtro', { '.gitattributes': '*.slow filter=slow\n', 'a.slow': 'x\n' });
    slow.git('config', 'filter.slow.clean', 'node -e "setTimeout(() => process.stdin.pipe(process.stdout), 1500)"');
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(slow.path, 'a.slow'), later, later); // il file sembra cambiato: git deve rileggerlo e passa dal filtro
    await saveWorkspaces([workspace([slow, fast], { id: 'w4' })]);
    const repos = (await client.get('/api/repos?ws=w4')).body as RepoInfo[];

    const start = Date.now();
    const arrivals: { id: string; at: number }[] = [];
    await client.lines('/api/status?ws=w4', undefined, (line) => { arrivals.push({ id: line.id, at: Date.now() - start }); });
    const total = Date.now() - start;
    expect(arrivals).toHaveLength(2);
    expect(arrivals[0]!.id).toBe(stateOf(fast, repos).id);
    expect(total).toBeGreaterThanOrEqual(1400);
    expect(arrivals[0]!.at).toBeLessThan(total - 800);
    await saveWorkspaces([ws]);
  });

  it('se il browser se ne va a metà il server continua a funzionare', async () => {
    const many = await Promise.all(Array.from({ length: 12 }, () => makeRepo()));
    await saveWorkspaces([workspace(many, { id: 'w5' })]);
    await client.get('/api/repos?ws=w5');
    const seen = await client.lines('/api/status?ws=w5', undefined, () => true);
    expect(seen).toHaveLength(1);
    expect((await client.get('/api/ping')).status).toBe(200);
    expect(await client.lines('/api/status?ws=w5')).toHaveLength(12);
    await saveWorkspaces([ws]);
  }, 30_000);
});

describe('eventi', () => {
  it('un commit fatto dal terminale produce un evento changed entro 2 s, e windows() conta le connessioni', async () => {
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    const id = repos.find((r) => r.path === repoB.path)!.id;
    const before = server.windows();
    const events: any[] = [];
    void client.lines('/api/events', undefined, (e) => { events.push(e); }).catch(() => {});
    await until(() => events.length > 0 && server.windows() === before + 1);
    expect(events[0]).toEqual({ type: 'alive' });

    const started = Date.now();
    repoB.commit('dal terminale');
    await until(() => events.some((e) => e.type === 'changed' && e.repo === id), 2000);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('più modifiche ravvicinate danno un solo evento per repository', async () => {
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    const id = repos.find((r) => r.path === repoA.path)!.id;
    const events: any[] = [];
    void client.lines('/api/events', undefined, (e) => { events.push(e); }).catch(() => {});
    await until(() => events.length > 0);
    for (let i = 0; i < 3; i++) repoA.commit(`rapido ${i}`);
    await until(() => events.some((e) => e.type === 'changed' && e.repo === id), 2000);
    await new Promise((r) => setTimeout(r, 600));
    expect(events.filter((e) => e.type === 'changed' && e.repo === id).length).toBeLessThanOrEqual(2);
  });

  it('windows() scende quando la finestra si chiude', async () => {
    const lone = await start();
    const own = await api(lone);
    expect(lone.windows()).toBe(0);
    let seen = 0;
    void own.lines('/api/events', undefined, () => { seen++; return seen >= 1; }).catch(() => {});
    await until(() => seen === 1);
    await until(() => lone.windows() === 0);
  });

  it('close() chiude gli eventi e termina', async () => {
    const lone = await start();
    const own = await api(lone);
    const done = own.lines('/api/events');
    await until(() => lone.windows() === 1);
    await lone.close();
    expect((await done)[0]).toEqual({ type: 'alive' });
    expect(lone.jobs()).toBe(0);
  });
});
