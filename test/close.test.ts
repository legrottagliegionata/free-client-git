import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../shared/api';
import { startServer } from '../server/http/server';
import { configDir, openDataFolder, saveWorkspaces } from '../server/workspace/config';
import { forgetInstance, newSecret, saveInstance, stopRunning, usualPort } from '../server/instance';
import { api } from './api';
import { cleanupFixtures, makeRepo, waitFor } from './fixtures';

const IS_WINDOWS = process.platform === 'win32';
let base: string;
beforeAll(async () => {
  await makeRepo(); // prepara l'ambiente isolato
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-chiusura-')));
});
afterAll(() => { rmSync(base, { recursive: true, force: true }); cleanupFixtures(); });

const until = async (done: () => boolean) => { for (const end = Date.now() + 10_000; !done(); await new Promise((ok) => setTimeout(ok, 20))) if (Date.now() > end) throw new Error('Non succede'); };
const snapshot = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort().map((name) => `${name} ${statSync(join(dir, name)).mtimeMs}`) : []);

describe('chiudere il server', () => {
  // Un finto git che si ferma, per decidere quando la lettura prosegue, non si scrive allo stesso modo su Windows.
  it.skipIf(IS_WINDOWS)('una lettura ancora in corso non scrive più nulla, né nella sua cartella né in quella che vale dopo', async () => {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    repo.git('switch', '-q', '-c', 'feature/T-1-x');
    repo.commit('mio');
    repo.git('push', '-q', '-u', 'origin', 'HEAD');
    repo.git('switch', '-q', 'develop');
    repo.commit('suo');
    repo.git('push', '-q');
    repo.git('switch', '-q', 'feature/T-1-x');
    repo.git('merge', '-q', '--no-edit', 'develop');
    repo.git('fetch', '-q');
    const ws: Workspace = { id: 'w1', name: 'prova', roots: [], excluded: [], extra: [repo.path], order: [], favorites: [], ticketPattern: 'T-\\d+', integration: {}, done: {}, autoFetchMinutes: null };
    await saveWorkspaces([ws]);

    const bin = join(base, 'bin');
    const [arrived, go] = [join(base, 'arrivato'), join(base, 'prosegui')];
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *for-each-ref*) echo x >> "${arrived}"; ${waitFor(go)};; esac\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const before = { path: process.env.PATH, home: process.env.GITWORKSPACES_HOME };
    const server = await startServer({ port: 0, webDir: base });
    const home = configDir();
    try {
      const client = await api(server);
      await client.get('/api/repos?ws=w1');
      process.env.PATH = `${bin}${delimiter}${before.path}`;
      const readings = [client.get('/api/tickets?ws=w1'), client.lines('/api/status?ws=w1')].map((r) => r.catch(() => null));
      await until(() => existsSync(arrived) && readFileSync(arrived, 'utf8').length >= 4);
      await server.close();
      await Promise.all(readings);
      const closed = snapshot(home);
      // Da qui in poi vale un'altra cartella: è ciò che succede a fine prova, quando si torna a quella dell'utente.
      process.env.GITWORKSPACES_HOME = join(base, 'altra');
      writeFileSync(go, '');
      await new Promise((ok) => setTimeout(ok, 2_500));
      expect(snapshot(join(base, 'altra'))).toEqual([]);
      expect(snapshot(home)).toEqual(closed);
    } finally {
      process.env.PATH = before.path;
      process.env.GITWORKSPACES_HOME = before.home;
    }
  }, 20_000);

  it('ciò che era già stato chiesto si scrive prima che la chiusura finisca, nella cartella di quando è stato chiesto', async () => {
    const list = (name: string): Workspace[] => [{ id: name, name, roots: [], excluded: [], extra: [], order: [], favorites: [], ticketPattern: 'x', integration: {}, done: {}, autoFetchMinutes: null }];
    const before = process.env.GITWORKSPACES_HOME;
    const [first, second] = [join(base, 'prima'), join(base, 'seconda')];
    const saved = (dir: string) => (JSON.parse(readFileSync(join(dir, 'workspaces.json'), 'utf8')) as { workspaces: Workspace[] }).workspaces.map((w) => w.id);
    try {
      process.env.GITWORKSPACES_HOME = first;
      const data = openDataFolder();
      const writes = data.run(() => [saveWorkspaces(list('uno')), saveWorkspaces(list('due'))]);
      const alone = saveWorkspaces(list('tre'));
      process.env.GITWORKSPACES_HOME = second;
      await data.close();
      expect(saved(first)).toEqual(['due']);
      await Promise.all([...writes, alone]);
      expect(saved(first)).toEqual(['tre']);
      await expect(data.run(() => saveWorkspaces(list('tardi')))).rejects.toThrow('chiuso');
      expect([saved(first), existsSync(second)]).toEqual([['tre'], false]);
    } finally { process.env.GITWORKSPACES_HOME = before; }
  });

  it('chi ferma il server da una richiesta può ancora scrivere dopo la chiusura', async () => {
    const secret = newSecret();
    const instance = { secret, build: 'prova', opened() {}, stop() { void server.close().then(() => forgetInstance(state)); } };
    const server = await startServer({ port: 0, webDir: base, instance });
    const state = { port: server.port, pid: process.pid, secret, usual: server.port };
    await saveInstance(state);
    // Finisce solo quando il segreto è stato tolto dal file, cioè con una scrittura che viene dopo la chiusura.
    expect(await stopRunning(state)).toBe(true);
    expect(await usualPort()).toBe(server.port);
  });

  it('la cartella vera dell\'utente non si può raggiungere dai test, neanche quando l\'ambiente torna quello di prima', () => {
    const home = process.env.GITWORKSPACES_HOME;
    cleanupFixtures();
    try {
      expect(configDir()).toContain('gitworkspaces-giro-');
      delete process.env.GITWORKSPACES_HOME;
      expect(configDir()).toContain('gitworkspaces-giro-');
    } finally { process.env.GITWORKSPACES_HOME = home; }
  });
});
