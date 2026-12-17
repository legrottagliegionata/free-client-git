import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { JobInfo, RepoInfo, RepoStatus, Ticket, Workspace } from '../shared/api';
import { systemFolderChooser } from '../server/desktop';
import { startServer } from '../server/http/server';
import { configDir, saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, waitFor, type TestRepo } from './fixtures';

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
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>prova</title><app-root ngCspNonce="CSP_NONCE"></app-root>');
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
    expect((await client.raw({ path: '/api/ping', headers: { origin: `http://127.0.0.1:${server.port}` } })).status).toBe(200);
    // localhost può risolvere anche su ::1, dove un altro utente potrebbe avere un proprio server sulla stessa porta.
    expect((await client.raw({ path: '/api/ping', headers: { origin: `http://localhost:${server.port}` } })).status).toBe(403);
  });

  it('la pagina porta un nonce diverso a ogni risposta, uguale nel corpo e nella CSP; le altre risposte non ne hanno', async () => {
    const page = async (path: string) => {
      const reply = await client.raw({ path, token: false });
      const csp = String(reply.headers['content-security-policy']);
      const nonce = /style-src 'self' 'nonce-([A-Za-z0-9+/=_-]{22,})'/.exec(csp)?.[1];
      expect(nonce, path).toBeDefined();
      expect(reply.body).toContain(`ngCspNonce="${nonce}"`);
      expect(reply.body).not.toContain('CSP_NONCE');
      expect(csp).not.toContain('unsafe');
      return nonce;
    };
    const nonces = [await page('/'), await page('/'), await page('/index.html'), await page('/pagina')];
    expect(new Set(nonces).size).toBe(nonces.length);
    for (const reply of [await client.raw({ path: '/app.js', token: false }), await client.get('/api/ping'), await client.raw({ path: '/assente.js', token: false })]) {
      expect(reply.headers['content-security-policy']).toContain("style-src 'self';");
    }
  });

  it('un Host estraneo dà 403, anche sui file statici', async () => {
    expect((await client.raw({ path: '/api/ping', headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { host: `evil.example:${server.port}` } })).status).toBe(403);
    expect((await client.raw({ path: '/', headers: { host: 'evil.example' }, token: false })).status).toBe(403);
    expect((await client.raw({ path: '/api/ping', headers: { host: `127.0.0.1:${server.port}` } })).status).toBe(200);
    expect((await client.raw({ path: '/api/ping', headers: { host: `localhost:${server.port}` } })).status).toBe(403);
    expect((await client.raw({ path: '/', headers: { host: `localhost:${server.port}` }, token: false })).status).toBe(403);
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
    for (const path of ['../fuori.txt', '/etc/passwd', 'a/../../fuori.txt']) {
      expect((await client.get(`/api/diff?${q}&staged=false&path=${encodeURIComponent(path)}`)).status, path).toBe(400);
      expect((await client.get(`/api/diff?${q}&staged=false&path=a&old=${encodeURIComponent(path)}`)).status, path).toBe(400);
    }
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
    expect(replies[0]!.headers['content-security-policy']).toContain("font-src 'self'");
    expect(replies[0]!.headers['content-security-policy']).toContain("manifest-src 'self'");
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

  it('una configurazione illeggibile o più recente arriva al browser con un messaggio chiaro', async () => {
    const file = join(configDir(), 'workspaces.json');
    const saved = readFileSync(file, 'utf8');
    try {
      for (const text of ['{ non è json', JSON.stringify({ version: 2, workspaces: [] })]) {
        writeFileSync(file, text);
        for (const path of ['/api/workspaces', '/api/repos?ws=w1']) {
          const reply = await client.get(path);
          expect(reply.status).toBe(500);
          expect(reply.body.code).toBe('failed');
          expect(reply.body.error).toContain(file);
          expect(reply.body.error).toContain('non è stato modificato');
          expect(reply.body.error).not.toMatch(/Unexpected|Expected|position|JSON\.parse/);
        }
        expect((await client.put('/api/workspaces', [ws])).body.error).toContain(file);
        expect(readFileSync(file, 'utf8')).toBe(text);
      }
    } finally {
      writeFileSync(file, saved);
    }
  });

  it('le richieste di scrittura non ancora previste non esistono', async () => {
    expect((await client.post('/api/group/rebase', {})).status).toBe(404);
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

  it('tolto un workspace, del suo stato nell\'interfaccia non resta nulla; il resto non si tocca', async () => {
    const before = (await client.get('/api/workspaces')).body as Workspace[];
    const [one, two] = [workspace([repoA], { id: 'da-togliere' }), workspace([repoA], { id: 'resta' })];
    await client.put('/api/workspaces', [...before, one, two]);
    await client.put('/api/ui', { active: 'resta', colors: { 'da-togliere': 1, resta: 2 }, workspaces: { 'da-togliere': { tabs: ['a'] }, resta: { tabs: ['b'] } } });
    await client.put('/api/workspaces', [...before, two]);
    const ui = (await client.get('/api/ui')).body;
    expect([Object.keys(ui.workspaces), ui.colors, ui.active]).toEqual([expect.not.arrayContaining(['da-togliere']), { resta: 2 }, 'resta']);
    expect(ui.workspaces.resta).toEqual({ tabs: ['b'] });
    await client.put('/api/workspaces', before);
  });

  it('un percorso si riconosce come repository, altrimenti si dice perché no', async () => {
    const ask = async (path: unknown) => client.post('/api/repository', { path });
    const repos = (await client.get('/api/repos?ws=w1')).body as RepoInfo[];
    expect((await ask(repoA.path)).body).toEqual({ id: repos.find((r) => r.path === repoA.path)!.id, path: repoA.path, name: 'work' });
    // Con la barra in fondo, o passando da un collegamento, è sempre lo stesso.
    expect((await ask(`${repoA.path}/`)).body.path).toBe(repoA.path);
    const link = join(base, 'collegamento');
    if (!IS_WINDOWS) { symlinkSync(repoA.path, link); expect((await ask(link)).body).toMatchObject({ id: repos.find((r) => r.path === repoA.path)!.id, path: link }); }
    const inside = join(repoA.path, 'cartella');
    mkdirSync(inside);
    for (const [path, words] of [[base, 'non è un repository git'], [inside, 'non è un repository git'], [join(base, 'non-esiste'), 'non esiste'], ['relativa', 'percorso completo'], ['', 'percorso completo'], [3, 'percorso completo']]) {
      const reply = await ask(path);
      expect([path, reply.status, reply.body.error]).toEqual([path, 400, expect.stringContaining(words as string)]);
    }
  });

  it('due finestre che salvano insieme non si cancellano lo stato: si uniscono i workspace, uno per uno', async () => {
    const other = await api(server);
    await client.put('/api/ui', { futuro: 1, workspaces: { w0: { tabs: ['z'] }, w1: { tabs: ['vecchia'], query: 'x' } } });
    await Promise.all(Array.from({ length: 10 }, (_, n) => [
      client.put('/api/ui', { workspaces: { w1: { tabs: [`a${n}`] } } }),
      other.put('/api/ui', { active: 'w2', workspaces: { w2: { tabs: [`b${n}`] } } }),
    ]).flat());
    expect((await client.get('/api/ui')).body).toMatchObject({
      futuro: 1, active: 'w2', workspaces: { w0: { tabs: ['z'] }, w1: { tabs: ['a9'] }, w2: { tabs: ['b9'] } },
    });
    expect((await client.get('/api/ui')).body.workspaces.w1).toEqual({ tabs: ['a9'] });
    expect((await client.put('/api/ui', { workspaces: ['w1'] })).status).toBe(400);
  });
});

describe('bozze dei messaggi', () => {
  const draft = (text: string, at: number) => ({ text, at, amend: null });
  const read = async () => (await client.get('/api/ui')).body.drafts;

  it('si uniscono per repository e per finestra: nessuna finestra cancella la bozza di un\'altra', async () => {
    const other = await api(server);
    await Promise.all(Array.from({ length: 10 }, (_, n) => [
      client.put('/api/ui', { drafts: { r1: { a: draft(`a${n}`, n + 1) } } }),
      other.put('/api/ui', { drafts: { r1: { b: draft(`b${n}`, n + 1) }, r2: { b: draft('altro', 5) } } }),
    ]).flat());
    expect(await read()).toEqual({ r1: { a: draft('a9', 10), b: draft('b9', 10) }, r2: { b: draft('altro', 5) } });
    // Salvare tab e filtri non le tocca.
    await client.put('/api/ui', { active: 'w1', workspaces: { w1: { tabs: [] } } });
    expect((await read()).r1.a.text).toBe('a9');
  });

  it('una bozza si toglie solo se è ancora quella che si è vista', async () => {
    await client.put('/api/ui', { drafts: { r3: { a: draft('vecchia', 1), b: draft('b', 1) } } });
    await client.put('/api/ui', { drafts: { r3: { a: draft('nuova', 2) } } });
    await client.put('/api/ui', { drafts: { r3: { a: { gone: 1 } } } });
    expect((await read()).r3.a.text).toBe('nuova');
    await client.put('/api/ui', { drafts: { r3: { a: { gone: 2 }, b: { gone: 1 } } } });
    expect((await read()).r3).toBeUndefined();
  });

  it('restano limitate: cinque finestre per repository, le più recenti', async () => {
    for (let n = 1; n <= 7; n++) await client.put('/api/ui', { drafts: { r4: { [`f${n}`]: draft(`t${n}`, n) } } });
    expect(Object.keys((await read()).r4).sort()).toEqual(['f3', 'f4', 'f5', 'f6', 'f7']);
    expect((await client.put('/api/ui', { drafts: [] })).status).toBe(400);
  });
});

describe('operazioni finite', () => {
  it.skipIf(IS_WINDOWS)('la bozza di un commit riuscito se ne va anche se la finestra si è chiusa prima dell\'esito; una diversa resta', async () => {
    const repo = await makeRepo();
    const mine = workspace([repo], { id: 'w8' });
    await client.put('/api/workspaces', [ws, mine]);
    const [info] = (await client.get('/api/repos?ws=w8')).body as RepoInfo[];
    const go = join(base, 'parti');
    mkdirSync(join(repo.path, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(repo.path, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${waitFor(go)}\n`, { mode: 0o755 });
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const draft = (text: string, amend: unknown = null) => ({ text, at: 1, amend });
    const head = repo.git('rev-parse', 'HEAD').trim();
    await client.put('/api/ui', { drafts: { [info!.id]: {
      chiusa: draft('feat: uno\n'), altra: draft('feat: due'), corregge: draft('feat: uno\n', { head, text: 'correzione', on: true }),
    }, altrove: { x: draft('feat: uno\n') } } });
    // La finestra chiede il commit e si chiude.
    await client.lines('/api/run', { ws: 'w8', repo: info!.id, operation: { op: 'commit', message: 'feat: uno\n', amend: false } }, () => true);
    const drafts = async () => (await client.get('/api/ui')).body.drafts as Record<string, Record<string, { text: string }>>;
    expect(Object.keys((await drafts())[info!.id]!).sort()).toEqual(['altra', 'chiusa', 'corregge']);
    writeFileSync(go, '');
    await vi.waitFor(async () => expect((await drafts())[info!.id]).toEqual({ altra: draft('feat: due'), corregge: draft('', { head, text: 'correzione', on: true }) }), 5_000);
    expect((await drafts()).altrove).toEqual({ x: draft('feat: uno\n') });
    // Lo stesso per una correzione: resta la bozza che c'era sotto.
    repo.git('reset', '-q', '--soft', 'HEAD');
    await client.put('/api/ui', { drafts: { [info!.id]: { corregge: { text: 'sotto', at: 2, amend: { head, text: 'correzione', on: true } } } } });
    await client.lines('/api/run', { ws: 'w8', repo: info!.id, operation: { op: 'commit', message: 'correzione', amend: true } });
    expect((await drafts())[info!.id]!.corregge).toEqual({ text: 'sotto', at: 2, amend: null });
    await client.put('/api/workspaces', [ws]);
  });

  it.skipIf(IS_WINDOWS)('chi ha perso la risposta trova l\'output mentre arriva e l\'esito vero; di quelle sull\'indice non resta nulla', async () => {
    const repo = await makeRepo();
    const mine = workspace([repo], { id: 'w9' });
    await client.put('/api/workspaces', [ws, mine]);
    const [info] = (await client.get('/api/repos?ws=w9')).body as RepoInfo[];
    const hook = join(repo.path, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(repo.path, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho "controllo i file"\n${waitFor(join(base, 'vai'))}\necho "manca un test"\nexit 1\n`, { mode: 0o755 });
    repo.write('a.txt', 'a\n');
    await client.lines('/api/run', { ws: 'w9', repo: info!.id, operation: { op: 'stage', paths: ['a.txt'] } });
    const jobs = async () => (await client.get('/api/jobs?ws=w9')).body as JobInfo[];
    expect(await jobs()).toEqual([]);
    const { job } = (await client.lines('/api/run', { ws: 'w9', repo: info!.id, operation: { op: 'commit', message: 'x', amend: false } }, () => true))[0] as { job: string };
    await vi.waitFor(async () => expect((await jobs())[0]).toMatchObject({ id: job, kind: 'commit', output: 'controllo i file' }));
    expect((await jobs())[0]!.ended).toBeUndefined();
    writeFileSync(join(base, 'vai'), '');
    await vi.waitFor(async () => expect((await jobs())[0]).toEqual({
      id: job, kind: 'commit', repos: [info!.id], started: expect.any(Number), ended: expect.any(Number),
      outcome: { ok: false, code: 'failed', message: expect.stringContaining('commit non è riuscito') }, output: 'controllo i file\nmanca un test',
    }), 5_000);
    await client.put('/api/workspaces', [ws]);
  });
});

describe('un file solo', () => {
  it('si sa se è cambiato senza rileggere lo stato', async () => {
    const [info] = ((await client.get('/api/repos?ws=w1')).body as RepoInfo[]).filter((r) => r.path === repoB.path);
    const ask = async (path: string) => client.get(`/api/file?ws=w1&repo=${info!.id}&path=${encodeURIComponent(path)}`);
    repoB.write('uno solo.txt', 'a\n');
    const line = (await client.lines(`/api/status?ws=w1&repo=${info!.id}`))[0] as RepoStatus;
    const listed = line.files.find((f) => f.path === 'uno solo.txt')!.mark!;
    const first = (await ask('uno solo.txt')).body as { work: string };
    expect(listed.startsWith(`${first.work} `)).toBe(true);
    repoB.write('uno solo.txt', 'più lungo\n');
    expect((await ask('uno solo.txt')).body).not.toEqual(first);
    rmSync(join(repoB.path, 'uno solo.txt'));
    expect((await ask('uno solo.txt')).body).toEqual({ work: '-' });
    for (const path of ['../fuori.txt', '/etc/passwd', 'a/../../b']) expect((await ask(path)).status).toBe(400);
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

  it('lo stato non lancia git cherry', async () => {
    const repo = await makeRepo({ remote: true });
    repo.git('checkout', '-b', 'feature/y');
    repo.commit('lavoro');
    await saveWorkspaces([workspace([repo], { id: 'w2b' })]);
    const trace = join(base, 'trace.log');
    process.env.GIT_TRACE = trace;
    try {
      expect(await client.lines('/api/status?ws=w2b')).toHaveLength(1);
    } finally {
      delete process.env.GIT_TRACE;
    }
    const log = readFileSync(trace, 'utf8');
    expect(log).toContain('status'); // la traccia funziona
    expect(log).not.toMatch(/\bcherry\b/);
    await saveWorkspaces([ws]);
  });

  it('si chiedono insieme più repository, e quelli di cui sono cambiati solo i riferimenti', async () => {
    const repo = await makeRepo({ remote: true });
    const path = join(repo.path, '..', 'wt');
    repo.git('worktree', 'add', '-q', '-b', 'feature/z', path);
    const other = await makeRepo();
    await saveWorkspaces([workspace([repo, other], { id: 'w2d' })]);
    const repos = (await client.get('/api/repos?ws=w2d')).body as RepoInfo[];
    const [main, wt, lone] = [stateOf(repo, repos).id, repos.find((r) => r.main !== null)!.id, stateOf(other, repos).id];
    const ask = async (query: string) => (await client.lines(`/api/status?ws=w2d${query}`)) as RepoStatus[];
    const ids = (lines: RepoStatus[]) => lines.map((l) => l.id).sort();
    expect(ids(await ask(''))).toEqual([main, wt, lone].sort());
    expect(ids(await ask(`&repo=${main},${lone}`))).toEqual([main, lone].sort());
    // Un file cambiato non dà avvisi: si vede solo in chi si chiede per intero.
    writeFileSync(join(path, 'nuovo.txt'), 'x');
    writeFileSync(join(repo.path, 'nuovo.txt'), 'x');
    const lines = await ask(`&repo=${main}&shared=${wt}`);
    expect(ids(lines)).toEqual([main, wt].sort());
    expect(lines.find((l) => l.id === main)!.files.length).toBe(1);
    expect(lines.find((l) => l.id === wt)!.files.length).toBe(0);
    expect((await ask(`&repo=${wt}`))[0]!.files.length).toBe(1);
    expect((await ask(`&shared=${wt}`))[0]!.files.length).toBe(1);
    for (const bad of ['repo=x', 'shared=../..', `repo=${main},`]) expect((await client.get(`/api/status?ws=w2d&${bad}`)).status).toBe(400);
    // Uno che non c'è più non toglie gli altri; se non ce n'è nessuno è un errore.
    const gone = '0123456789abcdef';
    expect((await ask(`&repo=${main},${gone}`)).map((l) => [l.id, l.error !== undefined]).sort()).toEqual([[main, false], [gone, true]].sort());
    expect((await client.get(`/api/status?ws=w2d&repo=${gone}`)).status).toBe(404);
    await saveWorkspaces([ws]);
  });

  it('il branch di integrazione locale senza upstream valido conta i commit non inviati', async () => {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    repo.git('branch', '--unset-upstream', 'develop');
    repo.commit('non inviato');
    repo.git('checkout', '-b', 'altro');
    await saveWorkspaces([workspace([repo], { id: 'w2c' })]);
    const lines = await client.lines('/api/status?ws=w2c');
    expect(lines[0]).toMatchObject({ branch: 'altro', integration: 'refs/remotes/origin/develop', otherAhead: 1 });
    await saveWorkspaces([ws]);
  });

  it('una richiesta abbandonata durante la scoperta non lancia git status', async () => {
    const log = join(base, 'conteggio.log');
    writeFileSync(log, '');
    process.env.COUNT_LOG = log;
    const many = await Promise.all(Array.from({ length: 6 }, () => makeRepo()));
    for (const repo of many) {
      repo.commit('filtro', { '.gitattributes': '*.cnt filter=cnt\n', 'a.cnt': 'x\n' });
      repo.git('config', 'filter.cnt.clean', 'node -e "require(\'fs\').appendFileSync(process.env.COUNT_LOG, \'x\'); process.stdin.pipe(process.stdout)"');
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(repo.path, 'a.cnt'), later, later);
    }
    await saveWorkspaces([workspace(many, { id: 'w6' })]);
    await new Promise<void>((ok) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: '/api/status?ws=w6', headers: { 'x-gitworkspaces-token': client.token } });
      req.on('error', () => {});
      req.end();
      setTimeout(() => { req.destroy(); ok(); }, 5);
    });
    await new Promise((r) => setTimeout(r, 2500));
    expect(readFileSync(log, 'utf8')).toBe('');
    delete process.env.COUNT_LOG;
    await saveWorkspaces([ws]);
  }, 30_000);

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

  it('di un repository la cui cartella non c\'è più lo dice ogni richiesta, non solo lo stato', async () => {
    const gone = await makeRepo();
    await saveWorkspaces([workspace([gone], { id: 'w3b' })]);
    const id = ((await client.get('/api/repos?ws=w3b')).body as RepoInfo[])[0]!.id;
    rmSync(join(gone.path, '..'), { recursive: true, force: true });
    for (const path of ['log', 'branches', `commit?sha=${'a'.repeat(40)}`, 'diff?path=a.txt&staged=false', 'replaced?ref=refs/heads/main']) {
      const reply = await client.get(`/api/${path}${path.includes('?') ? '&' : '?'}ws=w3b&repo=${id}`);
      expect([path, reply.status, reply.body]).toEqual([path, 404, { error: 'La cartella del repository non esiste più' }]);
    }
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

describe('avvii successivi', () => {
  it('solo chi conosce il segreto ottiene un codice, e senza segreto nessuno', async () => {
    const ask = async (to: Running, body: object) => (await api(to)).raw({ method: 'POST', path: '/api/instance', headers: JSON_HEADERS, body: JSON.stringify(body), token: false });
    const closed = await start();
    const guarded = await startServer({ port: 0, webDir, instance: { secret: 'a'.repeat(64), build: 'prova', opened() {}, stop() { throw new Error('non deve fermarsi'); } } });
    open.push(guarded);
    for (const target of [closed, guarded]) {
      for (const body of [{}, { action: 'open' }, { action: 'token', nonce: 'n', proof: 'b'.repeat(64) }, { action: 'stop', nonce: 'n', proof: 'b'.repeat(64) }, { nonce: 'n', proof: 3 }]) {
        const reply = await ask(target, body);
        expect(reply.status).toBe(401);
        expect(reply.body).toEqual({ error: expect.any(String) });
      }
    }
  });
});

describe('versione del programma', () => {
  it('la pagina e il flusso degli eventi dicono con quale build è in esecuzione il server', async () => {
    const pages = join(base, 'web-build');
    mkdirSync(pages);
    writeFileSync(join(pages, 'index.html'), '<meta name="gitworkspaces-build" content="PAGE_BUILD">');
    const build = '1.0.0+"<a>&$&';
    const built = await startServer({ port: 0, webDir: pages, instance: { secret: 'a'.repeat(64), build, opened() {}, stop() {} } });
    open.push(built);
    const page = await (await api(built)).raw({ path: '/', token: false });
    expect(page.body).toBe('<meta name="gitworkspaces-build" content="1.0.0+&#34;&#60;a&#62;&#38;$&#38;">');
    const first = await (await api(built)).lines('/api/events', undefined, () => true);
    expect(first).toEqual([{ type: 'alive', build }]);
    // Senza build la pagina non ha nulla da confrontare.
    const plain = await api(await start(pages));
    expect((await plain.raw({ path: '/', token: false })).body).toBe('<meta name="gitworkspaces-build" content="">');
    expect(await plain.lines('/api/events', undefined, () => true)).toEqual([{ type: 'alive' }]);
  });
});

describe('scelta di una cartella', () => {
  it('dove non c\'è una finestra di sistema il pulsante non serve', async () => {
    expect((await client.get('/api/folder')).body).toEqual({ available: false });
    expect((await client.post('/api/folder', {})).status).toBe(400);
  });

  it('restituisce la cartella scelta o nulla, una richiesta alla volta', async () => {
    const answers: ((value: string | null) => void)[] = [];
    let stopped = 0;
    const chooser = { choose: () => new Promise<string | null>((ok) => { answers.push(ok); }), close: () => { stopped++; } };
    const lone = await startServer({ port: 0, webDir, chooser });
    open.push(lone);
    const own = await api(lone);
    expect((await own.get('/api/folder')).body).toEqual({ available: true });
    expect((await own.raw({ method: 'POST', path: '/api/folder', headers: JSON_HEADERS, body: '{}', token: false })).status).toBe(401);
    const first = own.post('/api/folder', {});
    await until(() => answers.length === 1);
    const second = await own.post('/api/folder', {});
    expect([second.status, answers.length]).toEqual([409, 1]);
    answers[0]!('/progetti/à b');
    expect((await first).body).toEqual({ folder: '/progetti/à b' });
    const cancelled = own.post('/api/folder', {});
    await until(() => answers.length === 2);
    answers[1]!(null);
    expect((await cancelled).body).toEqual({ folder: null });
    await lone.close();
    expect(stopped).toBe(1);
  });

  it.skipIf(IS_WINDOWS)('la finestra di macOS: percorso senza barra finale, annullamento, errore, chiusura', async () => {
    expect(systemFolderChooser('linux')).toBeUndefined();
    const bin = mkdtempSync(join(base, 'bin-'));
    const path = process.env.PATH;
    const fake = (text: string) => writeFileSync(join(bin, 'osascript'), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    try {
      const chooser = systemFolderChooser('darwin')!;
      fake("echo '/Users/anna/I miei progetti à/'");
      expect(await chooser.choose()).toBe('/Users/anna/I miei progetti à');
      fake('echo /');
      expect(await chooser.choose()).toBe('/');
      fake('echo');
      expect(await chooser.choose()).toBeNull();
      fake('exit 1');
      await expect(chooser.choose()).rejects.toThrow();
      fake('exec sleep 60');
      const pending = chooser.choose();
      chooser.close();
      await expect(pending).rejects.toThrow();
    } finally { process.env.PATH = path; }
  });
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
    expect(events.filter((e) => e.type === 'changed' && e.repo === id)).toHaveLength(1);
  });

  async function listen(wsId: string) {
    const events: any[] = [];
    void client.lines('/api/events', undefined, (e) => { events.push(e); }).catch(() => {});
    await until(() => events.length > 0);
    const changed = (id: string) => events.filter((e) => e.type === 'changed' && e.repo === id).length;
    const quiet = async () => { await new Promise((r) => setTimeout(r, 700)); events.length = 1; };
    return { events, changed, quiet, wsId };
  }

  it('un evento dice che cosa è cambiato: l\'indice, i riferimenti o l\'elenco dei worktree', async () => {
    const repo = await makeRepo();
    await saveWorkspaces([workspace([repo], { id: 'w12' })]);
    const id = ((await client.get('/api/repos?ws=w12')).body as RepoInfo[])[0]!.id;
    const { events, quiet } = await listen('w12');
    await quiet();
    const what = () => [...new Set(events.filter((e) => e.repo === id).map((e) => e.what))];
    for (const [act, expected] of [
      [() => { repo.write('x.txt', 'x'); repo.git('add', '-A'); }, 'index'],
      [() => { repo.git('commit', '-q', '-m', 'x'); }, 'refs'],
      [() => { repo.git('worktree', 'add', '-q', '-b', 'wt', join(repo.path, '..', 'wt')); }, 'worktrees'],
    ] as const) {
      act();
      await until(() => what().length > 0, 2000);
      expect(what()).toEqual([expected]);
      await quiet();
    }
    // Uno stage fatto da qui riguarda solo l'indice; un commit anche i riferimenti.
    repo.write('y.txt', 'y');
    for (const [operation, expected] of [[{ op: 'stage', paths: ['.'] }, 'index'], [{ op: 'commit', message: 'y', amend: false }, 'refs']] as const) {
      await client.lines('/api/run', { ws: 'w12', repo: id, operation });
      await until(() => what().length > 0, 2000);
      expect(what()).toEqual([expected]);
      await quiet();
    }
    await saveWorkspaces([ws]);
  }, 20_000);

  it('mentre si salva la configurazione non si perde ciò che cambia nei repository', async () => {
    const repo = await makeRepo();
    const list = workspace([repo], { id: 'w14' });
    await client.put('/api/workspaces', [list]);
    const id = ((await client.get('/api/repos?ws=w14')).body as RepoInfo[])[0]!.id;
    const codes = async () => ((await client.get('/api/tickets?ws=w14&changed=')).body as { code: string | null }[]).map((t) => t.code).filter((code) => code !== null);
    expect(await codes()).toEqual([]);
    const { changed, quiet } = await listen('w14');
    await quiet();
    // Nessuno ha ancora richiesto l'elenco con la configurazione nuova.
    await client.put('/api/workspaces', [{ ...list, name: 'altro nome' }]);
    repo.git('branch', 'feature/S3-1-a');
    await until(() => changed(id) > 0, 2000);
    expect(await codes()).toEqual(['S3-1']);
    await client.put('/api/workspaces', [ws]);
  });

  it('quando cambia ciò che si osserva, di nessuno ci si fida più: un avviso può essersi perso', async () => {
    const repo = await makeRepo();
    const path = join(repo.path, '..', 'wt-1');
    repo.git('worktree', 'add', '-q', '-b', 'uno', path);
    await saveWorkspaces([workspace([repo], { id: 'w15' })]);
    const wt = ((await client.get('/api/repos?ws=w15')).body as RepoInfo[]).find((r) => r.main !== null)!.id;
    const files = async () => ((await client.lines(`/api/status?ws=w15&shared=${wt}`))[0] as RepoStatus).files.length;
    expect(await files()).toBe(0);
    // Come un git add di cui non arriva l'avviso.
    writeFileSync(join(path, 'nuovo.txt'), 'x');
    expect(await files()).toBe(0);
    repo.git('worktree', 'add', '-q', '-b', 'due', join(repo.path, '..', 'wt-2'));
    await client.get('/api/repos?ws=w15');
    expect(await files()).toBe(1);
    await saveWorkspaces([ws]);
  });

  it('e nemmeno dei branch, neanche in un altro repository: i ticket si rileggono', async () => {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    const other = await makeRepo();
    // Un commit suo: innestare un antenato di develop su develop farebbe un ciclo, e git non finirebbe più.
    repo.git('switch', '-q', '-c', 'feature/S3-1-a');
    repo.commit('lavoro');
    repo.git('switch', '-q', 'develop');
    repo.commit('avanti');
    repo.git('push', '-q', 'origin', 'develop');
    await saveWorkspaces([workspace([repo, other], { id: 'w18' })]);
    const late = async (query = '&changed=') => ((await client.get(`/api/tickets?ws=w18${query}`)).body as Ticket[]).find((t) => t.code === 'S3-1')!.groups[0]!.branches[0]!.branch.late;
    await client.get('/api/repos?ws=w18');
    expect(await late('')).toBe(1);
    // Nessun avviso dice di un commit sostituito: è come uno che si perde.
    repo.git('replace', '--graft', 'feature/S3-1-a', 'develop');
    expect(await late()).toBe(1);
    other.git('worktree', 'add', '-q', '-b', 'due', join(other.path, '..', 'wt'));
    await client.get('/api/repos?ws=w18');
    expect(await late()).toBe(0);
    await saveWorkspaces([ws]);
  });

  it('un worktree nuovo si annuncia a ogni workspace che mostra qualcuno della stessa famiglia', async () => {
    const repo = await makeRepo();
    const far = realpathSync(mkdtempSync(join(base, 'alberi-')));
    repo.git('worktree', 'add', '-q', '-b', 'uno', join(far, 'uno'));
    await saveWorkspaces([workspace([repo], { id: 'w16', excluded: [join(far, 'uno')] }), workspace([], { id: 'w17', roots: [far] })]);
    const ids = async (id: string) => ((await client.get(`/api/repos?ws=${id}`)).body as RepoInfo[]).map((r) => r.id);
    const [[main], [tree]] = [await ids('w16'), await ids('w17')];
    const { events, quiet } = await listen('w17');
    await quiet();
    repo.git('worktree', 'add', '-q', '-b', 'due', join(far, 'due'));
    const told = () => new Set(events.filter((e) => e.what === 'worktrees').map((e) => e.repo));
    await until(() => told().size > 1, 2000);
    expect(told()).toEqual(new Set([main, tree]));
    await saveWorkspaces([ws]);
  });

  it('i ticket con "changed" comprendono ciò che il server ha visto cambiare, e senza rileggono tutto', async () => {
    const repo = await makeRepo();
    const other = await makeRepo();
    await saveWorkspaces([workspace([repo, other], { id: 'w13' })]);
    const repos = (await client.get('/api/repos?ws=w13')).body as RepoInfo[];
    const read = async (query = '') => ((await client.get(`/api/tickets?ws=w13${query}`)).body as { code: string | null }[]).map((t) => t.code).filter((code) => code !== null);
    expect(await read()).toEqual([]);
    const { changed } = await listen('w13');
    repo.git('branch', 'feature/S3-1-a');
    const id = repos.find((r) => r.path === repo.path)!.id;
    const theirs = repos.find((r) => r.path === other.path)!.id;
    await until(() => changed(id) > 0, 2000);
    // Chi chiede nomina un altro repository: quello cambiato lo sa il server.
    expect(await read(`&changed=${theirs}`)).toEqual(['S3-1']);
    expect(await read('&changed=')).toEqual(['S3-1']);
    expect(await read()).toEqual(['S3-1']);
    for (const bad of ['x', '../..', `${id},`, `${id} `]) expect((await client.get(`/api/tickets?ws=w13&changed=${encodeURIComponent(bad)}`)).status).toBe(400);
    // Un repository che non c'è più non è un errore: l'elenco può essere cambiato nel frattempo.
    expect((await client.get('/api/tickets?ws=w13&changed=0123456789abcdef')).status).toBe(200);
    await saveWorkspaces([ws]);
  });

  it('segue refs/remotes anche se non esisteva all\'avvio, e di nuovo dopo un push dal terminale', async () => {
    const repo = await makeRepo();
    expect(() => statSync(join(repo.path, '.git', 'refs', 'remotes'))).toThrow();
    await saveWorkspaces([workspace([repo], { id: 'w8' })]);
    const id = ((await client.get('/api/repos?ws=w8')).body as RepoInfo[])[0]!.id;
    const remote = join(base, 'remoto.git');
    execFileSync('git', ['init', '-q', '--bare', '--initial-branch', 'main', remote]);
    const { changed, quiet } = await listen('w8');
    repo.git('remote', 'add', 'origin', remote);
    repo.git('push', '-u', 'origin', 'main');
    await until(() => changed(id) > 0, 2000);
    await quiet();
    repo.commit('secondo');
    await quiet();
    repo.git('push');
    await until(() => changed(id) > 0, 2000);
    await client.get('/api/repos?ws=w8');
    await quiet();
    repo.commit('terzo');
    repo.git('push');
    await until(() => changed(id) > 0, 2000);
    await saveWorkspaces([ws]);
  });

  it('i branch chiamati come cartelle ignorate (logs/, objects/) producono eventi', async () => {
    const repo = await makeRepo();
    await saveWorkspaces([workspace([repo], { id: 'w9' })]);
    const id = ((await client.get('/api/repos?ws=w9')).body as RepoInfo[])[0]!.id;
    const { changed, quiet } = await listen('w9');
    for (const name of ['logs/y', 'objects/y']) {
      repo.git('branch', name);
      await until(() => changed(id) > 0, 2000);
      await quiet();
    }
    await saveWorkspaces([ws]);
  });

  it('i file temporanei e le cartelle logs e objects non producono eventi', async () => {
    const repo = await makeRepo();
    await saveWorkspaces([workspace([repo], { id: 'w10' })]);
    const id = ((await client.get('/api/repos?ws=w10')).body as RepoInfo[])[0]!.id;
    const { changed, quiet } = await listen('w10');
    const gitDir = join(repo.path, '.git');
    writeFileSync(join(gitDir, 'prova.lock'), 'x');
    writeFileSync(join(gitDir, 'refs', 'heads', 'prova.lock'), 'x');
    writeFileSync(join(gitDir, 'logs', 'prova'), 'x');
    writeFileSync(join(gitDir, 'objects', 'prova'), 'x');
    await quiet();
    expect(changed(id)).toBe(0);
    await saveWorkspaces([ws]);
  });

  it('un commit in un worktree collegato avvisa il worktree', async () => {
    const repo = await makeRepo();
    const wt = join(base, 'collegato');
    repo.git('worktree', 'add', '-q', wt, '-b', 'nel-worktree');
    await saveWorkspaces([workspace([repo], { id: 'w11' })]);
    const repos = (await client.get('/api/repos?ws=w11')).body as RepoInfo[];
    const linked = repos.find((r) => r.main !== null)!;
    expect(linked).toBeDefined();
    const { changed } = await listen('w11');
    writeFileSync(join(wt, 'nuovo.txt'), 'x');
    execFileSync('git', ['add', '-A'], { cwd: wt });
    execFileSync('git', ['commit', '-q', '-m', 'dal worktree'], { cwd: wt });
    await until(() => changed(linked.id) > 0, 2000);
    await saveWorkspaces([ws]);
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

  it('una finestra nascosta conta finché dà segni di vita', async () => {
    const lone = await start();
    const own = await api(lone);
    const say = (window: unknown, open: unknown) => own.post('/api/presence', { window, open });
    expect((await say('una', true)).status).toBe(200);
    expect((await say('due', true)).status).toBe(200);
    expect((await say('una', true)).status).toBe(200);
    expect(lone.windows()).toBe(2);
    await say('una', false);
    expect(lone.windows()).toBe(1);
    for (const [window, open] of [['', true], ['x'.repeat(65), true], [3, true], ['a/b', true], ['una', 'sì']]) expect((await say(window, open)).status).toBe(400);
    expect((await own.raw({ method: 'POST', path: '/api/presence', headers: JSON_HEADERS, body: '{"window":"x","open":true}', token: false })).status).toBe(401);
    expect(lone.windows()).toBe(1);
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
