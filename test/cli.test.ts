import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWindow } from '../server/desktop';
import { saveInstance, stopRunning, verifyRequest } from '../server/instance';
import { launch, shellEnvironment, usualPorts, type Launched } from '../server/launch';
import { createLifetime, createPresence } from '../server/lifetime';
import { waitFor } from './fixtures';

const IS_MAC = process.platform === 'darwin';
const IS_WINDOWS = process.platform === 'win32';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const MINUTE = 60_000;

let base: string;
let cli: string;
let updated: string;
let firstPort: number;
let home: string;
let opened: string;
let env: Record<string, string>;
let saved: NodeJS.ProcessEnv;
const pids = new Set<number>();
const children = new Set<ChildProcess>();
/** Commit lenti avviati dai test: il gruppo di processi di git e dei suoi hook, e il file che li fa finire. */
const slow = new Map<number, string>();
const listProcesses = () => execFileSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n').filter(Boolean)
  .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)!).map(([, pid, group, command]) => ({ pid: Number(pid), group: Number(group), command: command! }));
const inGroup = (group: number) => listProcesses().filter((p) => p.group === group).map((p) => p.command);

function script(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${text}\n`);
  chmodSync(file, 0o755);
  return file;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(check: () => T | Promise<T>, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('condizione non raggiunta in tempo');
    await pause(20);
  }
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
const state = (): { port?: number; pid?: number; secret?: string; usual?: number } | null => {
  try { return JSON.parse(readFileSync(join(home, 'server.json'), 'utf8')); } catch { return null; }
};
/** Il server attivo secondo il file di stato; il suo processo si chiude alla fine del test. */
const running = () => {
  const s = state();
  if (s?.pid === undefined || !alive(s.pid)) return null;
  pids.add(s.pid);
  // Le porte di tutti i giorni sono di chi usa GitWorkspaces, non dei test.
  if (s.port! >= 4810 && s.port! < 4830) throw new Error(`un test ascolta sulla porta ${s.port}`);
  return s as { port: number; pid: number; secret: string; usual?: number };
};

function freePort(): Promise<number> {
  return new Promise((ok) => {
    const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => ok(port)); });
  });
}
async function busy(port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer();
  await new Promise<void>((ok) => { server.once('error', () => ok()); server.listen(port, '127.0.0.1', ok); });
  return { server, port: (server.address() as { port: number } | null)?.port ?? port };
}

interface Run { child: ChildProcess; out(): string; err(): string; code: Promise<number | null> }
function start(args: string[], over: Record<string, string> = {}, entry = cli): Run {
  const child = spawn(process.execPath, [entry, ...args], { env: { ...env, ...over }, cwd: base, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { err += d; });
  return { child, out: () => out, err: () => err, code: new Promise((ok) => child.on('close', (code) => ok(code))) };
}

/** L'ennesimo indirizzo aperto. Il browser è un processo a sé: può scriverlo quando il comando è già finito. */
const openedUrl = (n: number) => until(() => lines(opened)[n]);

const session = async (url: string) => {
  const { origin, hash } = new URL(url);
  const reply = await fetch(`${origin}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: hash.slice(3) }) });
  return { status: reply.status, body: await reply.json() as { token: string; folder?: string } };
};

/** Un repository con una modifica in stage e un hook che dura finché non compare il file "basta". stubborn: non si ferma nemmeno se glielo si chiede. */
async function slowRepo(stubborn = false): Promise<string> {
  const repo = join(home, '..', 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => new Promise<void>((ok, ko) => execFile('git', args, { cwd: repo, env }, (error) => (error ? ko(error) : ok())));
  await git('init', '--initial-branch', 'main');
  await git('config', 'user.name', 'Prova');
  await git('config', 'user.email', 'prova@example.com');
  await git('config', 'commit.gpgsign', 'false');
  script(join(repo, '.git', 'hooks', 'pre-commit'), `${stubborn ? 'trap "" INT TERM; ' : ''}echo $$ > "${repo}.hook"; ${waitFor(`${repo}.basta`)}`);
  writeFileSync(join(repo, 'a.txt'), 'a');
  await git('add', '-A');
  mkdirSync(home);
  writeFileSync(join(home, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [{ id: 'w1', name: 'prova', roots: [], extra: [repo] }] }));
  return repo;
}

/** Chiede il commit e aspetta che l'hook sia in corso. */
async function slowCommit(url: string, repo: string): Promise<{ token: string; hook: number; reply: Promise<string> }> {
  const { token } = (await session(url)).body;
  const headers = { 'x-gitworkspaces-token': token, 'content-type': 'application/json' };
  const { origin } = new URL(url);
  const [info] = await (await fetch(`${origin}/api/repos?ws=w1`, { headers })).json() as { id: string }[];
  const reply = fetch(`${origin}/api/run`, { method: 'POST', headers, body: JSON.stringify({ ws: 'w1', repo: info!.id, operation: { op: 'commit', message: 'prova', amend: false } }) })
    .then((r) => r.text()).catch(() => '');
  const hook = Number(await until(() => lines(`${repo}.hook`)[0]));
  slow.set(listProcesses().find((p) => p.pid === hook)!.group, `${repo}.basta`);
  return { token, hook, reply };
}

const bundle = (outfile: string, id: string) => build({
  absWorkingDir: root, entryPoints: ['server/cli.ts'], outfile, bundle: true, format: 'esm', platform: 'node', target: 'node22', logLevel: 'error', define: { BUILD_ID: JSON.stringify(id) },
});

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-cli-')));
  cli = join(base, 'dist', 'cli.js');
  updated = join(base, 'dist', 'cli-aggiornato.js');
  await bundle(cli, '1.2.3+una');
  await bundle(updated, '1.2.3+altra');
  writeFileSync(join(base, 'package.json'), '{"type":"module","version":"1.2.3"}');
  mkdirSync(join(base, 'dist', 'web'));
  writeFileSync(join(base, 'dist', 'web', 'index.html'), '<!doctype html><title>prova</title>');
  mkdirSync(join(base, 'assets'));
  writeFileSync(join(base, 'assets', 'icon.icns'), 'icona di prova');
  // Al posto del browser: annota l'indirizzo.
  script(join(base, 'bin', 'browser'), 'printf \'%s\\n\' "$1" >> "$TEST_OPENED"');
  // Al posto degli avvisi e delle finestre di sistema: annota gli argomenti dopo il programma AppleScript.
  script(join(base, 'bin', 'osascript'), 'while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done; [ $# -gt 0 ] && shift && printf \'%s\\n\' "$@" >> "$TEST_ALERTS"');
  // Al posto della shell dell'utente: nessun profilo vero.
  script(join(base, 'bin', 'shell'), 'exec /bin/sh -c "$2"');
});

beforeEach(async () => {
  saved = { ...process.env };
  firstPort = await freePort();
  const own = mkdtempSync(join(base, 'caso-'));
  home = join(own, 'configurazione');
  opened = join(own, 'aperti');
  env = {
    PATH: [join(base, 'bin'), dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin', process.env.PATH ?? ''].join(delimiter),
    HOME: own, TMPDIR: tmpdir(), SHELL: join(base, 'bin', 'shell'), GIT_CONFIG_GLOBAL: join(own, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GITWORKSPACES_HOME: home, GITWORKSPACES_APPS: join(own, 'App'), GITWORKSPACES_BROWSER: join(base, 'bin', 'browser'),
    GITWORKSPACES_PORT: String(firstPort), TEST_OPENED: opened, TEST_ALERTS: join(own, 'avvisi'),
  };
  if (IS_WINDOWS) env = { ...process.env as Record<string, string>, ...env, PATH: process.env.PATH! };
});

afterEach(async () => {
  vi.useRealTimers();
  const last = state()?.pid;
  if (last !== undefined && last !== process.pid) pids.add(last);
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* già chiuso */ } }
  pids.clear();
  // Un server chiuso di forza non ferma ciò che ha avviato: qui sopra lo fanno i test, quindi ci pensano loro.
  for (const [group, stop] of slow) { writeFileSync(stop, ''); await until(() => inGroup(group).length === 0); }
  slow.clear();
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
});

afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

describe.skipIf(IS_WINDOWS)('avvio', () => {
  it('la finestra si apre su http://127.0.0.1, mai su localhost', async () => {
    const port = await freePort();
    const first = start(['--port', String(port)]);
    const url = await openedUrl(0);
    expect(url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/#c=[0-9a-f]{32}$`));
    expect((await session(url)).status).toBe(200);
    // Nel terminale non resta scritto un codice che nessuno deve usare.
    expect(first.out()).toContain(`http://127.0.0.1:${port}`);
    expect(first.out()).not.toContain('#c=');
  });

  it('un secondo avvio riusa il server attivo', async () => {
    const first = start(['--port', String(await freePort())]);
    const server = await until(running);
    await until(() => lines(opened).length === 1);
    const second = start([]);
    expect(await second.code).toBe(0);
    const urls = [await openedUrl(0), await openedUrl(1)];
    expect(lines(opened).length).toBe(2);
    expect(new URL(urls[1]!).port).toBe(String(server.port));
    expect(urls[1]).not.toBe(urls[0]);
    expect((await session(urls[1]!)).status).toBe(200);
    expect(state()).toEqual(server);
    expect(first.child.exitCode).toBeNull();
    if (!IS_WINDOWS) expect(statSync(join(home, 'server.json')).mode & 0o777).toBe(0o600);
  });

  it('due avvii nello stesso istante danno un solo server', async () => {
    const all = Array.from({ length: 5 }, () => start([]));
    await until(() => lines(opened).length === all.length, 20_000);
    expect(new Set(lines(opened).map((url) => new URL(url).port)).size).toBe(1);
    await until(() => all.filter((r) => r.child.exitCode === 0).length === all.length - 1);
    for (const url of lines(opened)) expect((await session(url)).status).toBe(200);
    expect(readdirSync(home).filter((name) => name.includes('lock'))).toEqual([]);
  }, 30_000);

  it('un avvio interrotto a metà non blocca i successivi', async () => {
    const dead = start(['--help']);
    await dead.code;
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'start.lock'), `${dead.child.pid} interrotto`);
    start(['--port', String(await freePort())]);
    await until(running);
  });

  it('se la 4810 è occupata da un altro programma usa la successiva', async () => {
    // Le porte vere si controllano senza aprirle; il passaggio alla successiva si prova altrove.
    delete process.env.GITWORKSPACES_PORT;
    expect([...usualPorts(null)]).toEqual(Array.from({ length: 20 }, (_, n) => 4810 + n));
    expect([...usualPorts(4812)].slice(0, 3)).toEqual([4812, 4810, 4811]);
    const other = await busy(firstPort);
    try {
      start([]);
      const server = await until(running);
      expect(server.port).toBeGreaterThan(firstPort);
      expect(server.port).toBeLessThan(firstPort + 20);
    } finally { other.server.close(); }
  });

  it('una porta chiesta dall\'utente e già occupata si segnala', async () => {
    const other = await busy();
    try {
      const run = start(['--port', String(other.port)]);
      expect(await run.code).toBe(1);
      expect(run.err()).toContain(`La porta ${other.port} è occupata`);
    } finally { other.server.close(); }
  });

  it('a un nuovo avvio riprende porta e token, così una finestra rimasta aperta si ricollega', async () => {
    const other = await busy(firstPort);
    const first = start([]);
    const { port } = await until(running);
    expect(port).not.toBe(firstPort);
    const { token } = (await session(await openedUrl(0))).body;
    first.child.kill('SIGINT');
    expect(await first.code).toBe(0);
    expect(state()).toEqual({ usual: port });
    await new Promise((ok) => other.server.close(ok));
    start([]);
    expect((await until(running)).port).toBe(port);
    expect((await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { 'x-gitworkspaces-token': token } })).status).toBe(200);
  });

  it('un Ctrl+C appena il server si fa trovare dagli altri avvii lo chiude comunque per bene', async () => {
    for (let n = 0; n < 3; n++) {
      const run = start([]);
      // Senza pause: il segnale deve arrivare nell'istante in cui compare il file di stato.
      while (state()?.secret === undefined) await new Promise((ok) => setImmediate(ok));
      run.child.kill('SIGINT');
      expect([n, await run.code]).toEqual([n, 0]);
      // Il file non resta a dire che il server è attivo.
      expect(state()).toEqual({ usual: firstPort });
    }
  }, 30_000);

  it('una porta data con --port vale solo per quell\'avvio', async () => {
    const stop = async (run: Run) => { run.child.kill('SIGINT'); expect(await run.code).toBe(0); };
    const special = await freePort();
    const first = start(['--port', String(special)]);
    expect((await until(running)).port).toBe(special);
    await stop(first);
    const second = start([]);
    expect((await until(running)).port).toBe(firstPort);
    await stop(second);
    const third = start(['--port', String(special)]);
    expect((await until(running)).port).toBe(special);
    await stop(third);
    expect(state()).toEqual({ usual: firstPort });
  });

  it('se il server attivo non risponde ne avvia un altro e lo scrive', async () => {
    start([]);
    const stuck = await until(running);
    process.kill(stuck.pid, 'SIGSTOP');
    const second = start([]);
    const fresh = await until(() => { const s = running(); return s && s.pid !== stuck.pid ? s : null; }, 25_000);
    expect(fresh.port).not.toBe(stuck.port);
    expect(second.err()).toContain(`porta ${stuck.port}`);
    expect(second.err()).toContain('non risponde');
    expect(second.err().trim().split('\n').length).toBe(1);
    expect(second.err()).not.toContain(stuck.secret);
  }, 40_000);

  it('un file di stato rimasto non manda a un altro programma né il segreto né la finestra', async () => {
    const received: string[] = [];
    const impostor = createHttpServer((req, res) => {
      let text = '';
      req.on('data', (d) => { text += d; });
      req.on('end', () => { received.push(text); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ code: 'a'.repeat(32), proof: 'b'.repeat(64) })); });
    });
    await new Promise<void>((ok) => impostor.listen(0, '127.0.0.1', ok));
    const { port } = impostor.address() as { port: number };
    const secret = 'c'.repeat(64);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'server.json'), JSON.stringify({ port, pid: process.pid, secret }));
    try {
      start([]);
      const url = await openedUrl(0);
      expect(Number(new URL(url).port)).not.toBe(port);
      expect(received.length).toBe(1);
      expect(received[0]).not.toContain(secret);
      pids.add(state()!.pid!);
    } finally { impostor.close(); impostor.closeAllConnections(); }
  });

  it('[folder] arriva alla finestra con il percorso completo, senza comparire nell\'indirizzo', async () => {
    mkdirSync(join(base, 'i miei progetti à'), { recursive: true });
    const path = join(base, 'i miei progetti à');
    start(['i miei progetti à', '--port', String(await freePort())]);
    const first = await openedUrl(0);
    expect(first).not.toContain('progetti');
    expect((await session(first)).body.folder).toBe(path);
    expect(await start([path]).code).toBe(0);
    expect((await session(await openedUrl(1))).body.folder).toBe(path);

    const wrong = start(['non-esiste']);
    expect(await wrong.code).toBe(1);
    expect(wrong.err()).toContain('non-esiste');
  });

  it('--no-open scrive l\'indirizzo con il codice e non apre finestre', async () => {
    const run = start(['--no-open', '--port', String(await freePort())]);
    const url = await until(() => /http:\S+#c=\S+/.exec(run.out())?.[0]);
    expect((await session(url)).status).toBe(200);
    expect(lines(opened)).toEqual([]);
  });

  it.each([['normale', false], ['che non vuole fermarsi', true]])('Ctrl+C interrompe le operazioni in corso e chiude senza lasciare processi: hook %s', async (_name, stubborn) => {
    const repo = await slowRepo(stubborn);
    const run = start(['--port', String(await freePort())]);
    const url = await openedUrl(0);
    const { hook, reply: commit } = await slowCommit(url, repo);
    run.child.kill('SIGINT');
    expect(await run.code).toBe(0);
    expect(alive(hook)).toBe(false);
    for (const group of slow.keys()) expect(inGroup(group)).toEqual([]);
    expect(run.err()).toBe('');
    await commit;
  }, 30_000);

  it('"Ferma subito" ferma git e anche un hook che non vuole fermarsi, senza aspettare', async () => {
    const repo = await slowRepo(true);
    start(['--port', String(await freePort())]);
    const url = await openedUrl(0);
    const { token, reply } = await slowCommit(url, repo);
    const headers = { 'x-gitworkspaces-token': token, 'content-type': 'application/json' };
    const jobs = await (await fetch(`${new URL(url).origin}/api/jobs?ws=w1`, { headers })).json() as { id: string }[];
    const cancel = (force: boolean) => fetch(`${new URL(url).origin}/api/cancel`, { method: 'POST', headers, body: JSON.stringify({ job: jobs[0]!.id, ...(force ? { force } : {}) }) });
    await cancel(false);
    await pause(1_000);
    expect([...slow.keys()].every((group) => inGroup(group).length > 0)).toBe(true);
    // Chi ricarica la finestra sa che si sta già fermando.
    expect(await (await fetch(`${new URL(url).origin}/api/jobs?ws=w1`, { headers })).json()).toEqual([expect.objectContaining({ stopping: expect.any(Number) })]);
    await cancel(true);
    expect(await reply).toContain('"code":"cancelled"');
    for (const group of slow.keys()) expect(inGroup(group)).toEqual([]);
  }, 20_000);

  it('se il server cade per un errore, git e un hook che non vuole fermarsi non restano in giro', async () => {
    const repo = await slowRepo(true);
    const entry = join(base, 'dist', 'caduta.js');
    await build({
      absWorkingDir: root, outfile: entry, bundle: true, format: 'esm', platform: 'node', target: 'node22', logLevel: 'error',
      stdin: { resolveDir: root, loader: 'ts', contents: `import { git } from './server/git/run';\nvoid git(process.argv[2]!, ['commit', '-m', 'x'], { mode: 'write' });\nprocess.on('SIGUSR2', () => { throw new Error('caduta'); });` },
    });
    const run = start([repo], {}, entry);
    const hook = Number(await until(() => lines(`${repo}.hook`)[0]));
    const { group } = listProcesses().find((p) => p.pid === hook)!;
    slow.set(group, `${repo}.basta`);
    run.child.kill('SIGUSR2');
    expect(await run.code).not.toBe(0);
    expect(run.err()).toContain('caduta');
    // Anche senza il server l'hook ha il tempo di rimettere a posto ciò che ha spostato.
    await pause(1_000);
    expect(inGroup(group).length).toBeGreaterThan(0);
    await until(() => inGroup(group).length === 0, 20_000);
  }, 40_000);

  it('se il server cade durante un fetch automatico, git ha il tempo di togliere i suoi file di blocco', async () => {
    const entry = join(base, 'dist', 'caduta-fetch.js');
    const note = join(base, `fetch-${Date.now()}`);
    await build({
      absWorkingDir: root, outfile: entry, bundle: true, format: 'esm', platform: 'node', target: 'node22', logLevel: 'error',
      stdin: { resolveDir: root, loader: 'ts', contents: `import { git } from './server/git/run';\nvoid git(process.argv[2]!, ['-c', 'alias.lento=!' + process.argv[3], 'lento'], { mode: 'write', unattended: true });\nprocess.on('SIGUSR2', () => { throw new Error('caduta'); });` },
    });
    const script = `${note}.sh`;
    writeFileSync(script, `#!/bin/sh\ntrap 'sleep 0.3; rm -f "${note}.lock"; exit 1' INT TERM\n: > '${note}.lock'\ni=0; while [ $i -lt 200 ]; do i=$((i+1)); sleep 0.1; done\n`, { mode: 0o755 });
    const run = start([await slowRepo(), script], {}, entry);
    await until(() => existsSync(`${note}.lock`));
    run.child.kill('SIGUSR2');
    expect(await run.code).not.toBe(0);
    await until(() => !existsSync(`${note}.lock`), 5_000);
  }, 30_000);

  it('dopo un aggiornamento la versione nuova prende il posto di quella attiva, sulla stessa porta e con lo stesso token', async () => {
    const old = start(['--port', String(await freePort())]);
    const { port, pid } = await until(running);
    const { token } = (await session(await openedUrl(0))).body;
    // Più avvii insieme: uno solo prende il posto, gli altri lo riusano.
    const fresh = Array.from({ length: 4 }, () => start([], {}, updated));
    expect(await old.code).toBe(0);
    expect(old.out()).toContain('versione aggiornata');
    expect(old.err()).toBe('');
    await until(() => lines(opened).length === 5, 20_000);
    await until(() => fresh.filter((r) => r.child.exitCode === 0).length === 3);
    const now = running()!;
    expect(now.pid).not.toBe(pid);
    expect(new Set(lines(opened).map((url) => new URL(url).port))).toEqual(new Set([String(port)]));
    expect((await fetch(`http://127.0.0.1:${port}/api/ping`, { headers: { 'x-gitworkspaces-token': token } })).status).toBe(200);
    for (const url of lines(opened).slice(1)) expect((await session(url)).status).toBe(200);
    expect(fresh.map((r) => r.err())).toEqual(['', '', '', '']);
    // La porta l'aveva scelta --port: al prossimo avvio vale di nuovo quella di sempre.
    expect(now.usual).toBeUndefined();
  }, 40_000);

  it('con un\'operazione in corso l\'aggiornamento aspetta, e lo si dice', async () => {
    const repo = await slowRepo();
    const old = start([]);
    const server = await until(running);
    const { reply } = await slowCommit(await openedUrl(0), repo);
    const second = start([], {}, updated);
    expect(await second.code).toBe(0);
    expect(second.out()).toContain('prossimo avvio');
    expect(running()).toEqual(server);
    expect((await session(await openedUrl(1))).status).toBe(200);
    writeFileSync(`${repo}.basta`, '');
    expect(await reply).toContain('"ok":true');
    start([], {}, updated);
    expect(await old.code).toBe(0);
    expect((await until(running)).port).toBe(server.port);
  }, 20_000);

  it('la versione nuova aspetta che quella vecchia abbia liberato la porta', async () => {
    Object.assign(process.env, env);
    const secret = 'd'.repeat(64);
    const steps: string[] = [];
    // Un server che risponde subito e poi ci mette un po' a chiudersi.
    const slow = createHttpServer((req, res) => {
      let text = '';
      req.on('data', (d) => { text += d; });
      req.on('end', () => {
        res.end(JSON.stringify(verifyRequest(secret, JSON.parse(text))!({ stopped: true })));
        setTimeout(() => slow.close(() => { steps.push('porta libera'); writeFileSync(join(home, 'server.json'), '{}'); }), 400);
        res.on('close', () => slow.closeIdleConnections());
      });
    });
    await new Promise<void>((ok) => slow.listen(0, '127.0.0.1', ok));
    const instance = { port: (slow.address() as { port: number }).port, pid: process.pid, secret };
    await saveInstance(instance);
    expect(await stopRunning(instance)).toBe(true);
    steps.push('si parte');
    expect(steps).toEqual(['porta libera', 'si parte']);
  });

  it('se la versione nuova non può partire quella attiva resta', async () => {
    start([]);
    const server = await until(running);
    const bin = join(home, '..', 'bin');
    script(join(bin, 'git'), 'echo "git version 2.20.1"');
    const second = start([], { PATH: bin }, updated);
    expect(await second.code).toBe(1);
    expect(second.err()).toContain('2.20.1');
    expect(running()).toEqual(server);
  });

  it.each([
    ['assente', null, 'git non si trova'],
    ['precedente alla 2.36', 'git version 2.35.9', '2.35.9'],
  ])('git %s: messaggio chiaro e uscita 1', async (_, version, expected) => {
    const bin = join(home, '..', 'bin');
    mkdirSync(bin);
    if (version) script(join(bin, 'git'), `echo "${version}"`);
    const run = start([], { PATH: bin });
    expect(await run.code).toBe(1);
    expect(run.err()).toContain(expected);
    expect(run.err()).toContain('git 2.36 o successivo');
    expect(run.err()).not.toContain('    at ');
    expect(lines(opened)).toEqual([]);
  });

  it.each(['git version 2.36.0', 'git version 2.54.0 (Apple Git-157)', 'git version 3.0.1.windows.2'])('accetta %s', async (version) => {
    const bin = join(home, '..', 'bin');
    script(join(bin, 'git'), `echo "${version}"`);
    start(['--port', String(await freePort())], { PATH: bin });
    await until(running);
  });

  it('un\'opzione sconosciuta o incompleta si spiega e non avvia nulla', async () => {
    for (const args of [['--boh'], ['--port', 'x'], ['--port', '0'], ['--port', '70000'], ['a', 'b'], ['token'], ['icon', '--regenerate'], ['--remove']]) {
      const run = start(args);
      expect(await run.code, args.join(' ')).toBe(1);
      expect(run.err(), args.join(' ')).toContain('gitworkspaces [folder]');
    }
    expect(state()).toBeNull();
  }, 20_000);

  it('i comandi sono solo in inglese: quelli in italiano non valgono e lo si dice', async () => {
    for (const args of [['icona'], ['token', '--rigenera'], ['--porta', '4810'], ['--non-aprire'], ['--aiuto'], ['icon', '--rimuovi']]) {
      const run = start(args);
      expect(await run.code, args.join(' ')).toBe(1);
      expect(run.err(), args.join(' ')).toContain(args.at(-1) === '4810' ? '--porta' : args.at(-1)!);
      expect(run.err(), args.join(' ')).toContain('gitworkspaces icon --remove');
    }
    expect(existsSync(env.GITWORKSPACES_APPS!)).toBe(false);
    expect(state()).toBeNull();
  }, 20_000);

  it('--help e --version rispondono senza avviare nulla', async () => {
    for (const option of ['--help', '-h']) {
      const help = start([option]);
      expect([await help.code, help.err()]).toEqual([0, '']);
      for (const word of ['[folder]', 'icon --remove', 'token --regenerate', '--port', '--no-open', '--version']) expect(help.out()).toContain(word);
    }
    const version = start(['--version']);
    expect([await version.code, version.out()]).toEqual([0, '1.2.3\n']);
    expect(state()).toBeNull();
  });
});

describe.skipIf(IS_WINDOWS)('token --regenerate', () => {
  it('cambia il token anche al server attivo: quello vecchio non vale più', async () => {
    start(['--port', String(await freePort())]);
    const url = await openedUrl(0);
    const old = (await session(url)).body.token;
    const { origin } = new URL(url);
    const ping = async (token: string) => (await fetch(`${origin}/api/ping`, { headers: { 'x-gitworkspaces-token': token } })).status;
    const events = await fetch(`${origin}/api/events`, { headers: { 'x-gitworkspaces-token': old } });
    expect(await start(['token', '--regenerate']).code).toBe(0);
    await events.text(); // la connessione aperta con il vecchio token si chiude
    expect(await ping(old)).toBe(401);
    expect(await start([]).code).toBe(0);
    const fresh = (await session(await openedUrl(1))).body.token;
    expect(fresh).not.toBe(old);
    expect(await ping(fresh)).toBe(200);
    expect(readFileSync(join(home, 'token'), 'utf8').trim()).toBe(fresh);
  });

  it('funziona anche con il server spento', async () => {
    expect(await start(['token', '--regenerate']).code).toBe(0);
    const first = readFileSync(join(home, 'token'), 'utf8');
    expect(first).toMatch(/^[0-9a-f]{64}\n$/);
    expect(await start(['token', '--regenerate']).code).toBe(0);
    expect(readFileSync(join(home, 'token'), 'utf8')).not.toBe(first);
  });
});

describe('ciclo di vita', () => {
  let windows: number;
  let jobs: number;
  let stop: ReturnType<typeof vi.fn<() => void>>;
  const life = () => createLifetime({ windows: () => windows, jobs: () => jobs, stop });
  beforeEach(() => { vi.useFakeTimers(); windows = 0; jobs = 0; stop = vi.fn<() => void>(); });

  it('avviato dall\'icona si spegne 5 minuti dopo l\'ultima finestra, non durante un\'operazione', () => {
    life();
    windows = 1;
    vi.advanceTimersByTime(60 * MINUTE);
    windows = 0;
    vi.advanceTimersByTime(4.9 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
    jobs = 1;
    vi.advanceTimersByTime(60 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
    jobs = 0;
    vi.advanceTimersByTime(4.9 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0.5 * MINUTE);
    expect(stop).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60 * MINUTE);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('una finestra riaperta in tempo ferma il conto', () => {
    life();
    windows = 1;
    vi.advanceTimersByTime(MINUTE);
    windows = 0;
    vi.advanceTimersByTime(4 * MINUTE);
    windows = 1;
    vi.advanceTimersByTime(MINUTE);
    windows = 0;
    vi.advanceTimersByTime(4.9 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
  });

  it('senza nessuna finestra si spegne dopo 10 minuti; una nuova apertura ricomincia il conto', () => {
    const l = life();
    vi.advanceTimersByTime(9 * MINUTE);
    l.opened();
    vi.advanceTimersByTime(9.9 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0.5 * MINUTE);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('al risveglio del computer il conto ricomincia', () => {
    life();
    windows = 1;
    vi.advanceTimersByTime(MINUTE);
    windows = 0;
    vi.advanceTimersByTime(4 * MINUTE);
    vi.setSystemTime(Date.now() + 8 * 60 * MINUTE); // sospeso: i timer erano fermi
    vi.advanceTimersByTime(4.9 * MINUTE);
    expect(stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0.5 * MINUTE);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('una finestra vale finché dà segni di vita: si saluta, oppure tace per 5 minuti', () => {
    const presence = createPresence();
    presence.here('a');
    presence.here('b');
    presence.here('a');
    expect(presence.count()).toBe(2);
    presence.gone('b');
    expect(presence.count()).toBe(1);
    vi.advanceTimersByTime(4 * MINUTE);
    expect(presence.count()).toBe(1);
    presence.here('a');
    vi.advanceTimersByTime(4.9 * MINUTE);
    expect(presence.count()).toBe(1);
    vi.advanceTimersByTime(0.2 * MINUTE);
    expect(presence.count()).toBe(0);
  });

  describe.skipIf(IS_WINDOWS)('con il server vero e tempi brevi', () => {
    const times = { check: 20, idle: 150, first: 400, wake: 5_000 };
    const begin = async (icon: boolean) => {
      vi.useRealTimers();
      Object.assign(process.env, env);
      const started = await launch({ build: 'prova', icon, webDir: join(base, 'dist', 'web'), times });
      if (!started.server) throw new Error('atteso un server nuovo');
      return started as Launched & { server: NonNullable<Launched['server']> };
    };

    it('dall\'icona si spegne da solo e lascia solo la porta nel file di stato', async () => {
      const { server, port } = await begin(true);
      await server.closed;
      expect(state()).toEqual({ usual: port });
      await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    });

    it('avviato da terminale non si spegne da solo', async () => {
      const { server, port } = await begin(false);
      await pause(1_000);
      expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200);
      await server.close();
    });
  });
});

describe('shellEnvironment', () => {
  const shell = (text: string) => script(join(home, '..', 'shell di prova'), text);
  let written: string[];
  beforeEach(() => {
    written = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => { written.push(String(text)); return true; });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.skipIf(IS_WINDOWS)('legge PATH anche se il profilo della shell stampa altro testo, e dopo 5 s rinuncia', async () => {
    process.env.SOLO_QUI = 'processo';
    process.env.PATH = '/usr/bin:/bin';
    const noisy = shell('echo "Benvenuto {} PATH=/sbagliato"; echo rumore >&2; export PATH="/opt/à b/bin:$PATH"; export RIGHE="uno\ndue"; unset SOLO_QUI; export SSH_AUTH_SOCK=/tmp/agente; export GITWORKSPACES_HOME=/altrove; /bin/sh -c "$2"; echo "}arrivederci"');
    const found = await shellEnvironment(noisy);
    await pause(300); // la shell si chiude dopo la risposta
    expect(found).toMatchObject({ PATH: '/opt/à b/bin:/usr/bin:/bin', RIGHE: 'uno\ndue', SSH_AUTH_SOCK: '/tmp/agente', SOLO_QUI: 'processo' });
    expect(found.SHLVL).toBe(process.env.SHLVL);
    expect(found.PWD).toBe(process.env.PWD);
    expect(found.GITWORKSPACES_HOME).toBe(process.env.GITWORKSPACES_HOME);

    const mark = join(home, '..', 'pid');
    const stuck = shell(`trap '' TERM; echo $$ > "${mark}"; sleep 60 & wait; sleep 60`);
    expect(written).toEqual([]);
    const begun = Date.now();
    expect(await shellEnvironment(stuck)).toEqual({ ...process.env });
    expect(Date.now() - begun).toBeGreaterThan(4_500);
    expect(Date.now() - begun).toBeLessThan(6_500);
    await until(() => !alive(Number(lines(mark)[0])));
    expect(written.length).toBe(1);
    expect(written[0]).toContain('non ha risposto in 5 s');
    for (const value of [process.env.PATH!, 'processo', stuck]) expect(written[0]).not.toContain(value);
  }, 15_000);

  it('una shell che non esiste o che fallisce lascia l\'ambiente com\'è', async () => {
    expect(await shellEnvironment(join(home, 'nessuna'))).toEqual({ ...process.env });
    if (!IS_WINDOWS) expect(await shellEnvironment(shell('exit 3'))).toEqual({ ...process.env });
    expect(written.length).toBe(IS_WINDOWS ? 0 : 2);
    for (const line of written) expect(line).toContain('ambiente ridotto');
  });
});

describe('openWindow', () => {
  const url = 'http://127.0.0.1:4810/#c=x';
  const attempt = async (works: (command: string, args: string[]) => boolean, platform: NodeJS.Platform) => {
    const calls: string[][] = [];
    const kind = await openWindow(url, { platform, run: async (command, args) => { calls.push([command, ...args]); return works(command, args); } }).catch((error: Error) => error.message);
    return { kind, calls };
  };

  it('prova Edge, poi Chrome, in una finestra propria; altrimenti il browser predefinito', async () => {
    delete process.env.GITWORKSPACES_BROWSER;
    expect(await attempt(() => true, 'darwin')).toEqual({ kind: 'edge', calls: [['open', '-na', 'Microsoft Edge', '--args', `--app=${url}`]] });
    expect((await attempt((_, args) => !args.includes('Microsoft Edge'), 'darwin')).kind).toBe('chrome');
    const last = await attempt((_, args) => args.length === 1, 'darwin');
    expect([last.kind, last.calls.at(-1)]).toEqual(['browser', ['open', url]]);
    process.env.ProgramFiles = 'C:\\Program Files';
    for (const platform of ['win32', 'linux'] as const) {
      expect((await attempt(() => true, platform)).kind).toBe('edge');
      expect((await attempt((_, args) => !args.some((a) => a.startsWith('--app=')), platform)).kind).toBe('browser');
    }
  });

  it('se non si apre nulla il messaggio non contiene il codice', async () => {
    delete process.env.GITWORKSPACES_BROWSER;
    const { kind } = await attempt(() => false, 'darwin');
    expect(kind).toContain('finestra');
    expect(kind).not.toContain('#c=');
  });
});

describe.runIf(IS_MAC)('icona', () => {
  const app = () => join(env.GITWORKSPACES_APPS!, 'GitWorkspaces.app');
  const launcher = () => join(app(), 'Contents', 'MacOS', 'GitWorkspaces');
  const alerts = () => lines(env.TEST_ALERTS!);
  /** Come dal Finder: quasi nessuna variabile e la cartella corrente è la radice. */
  const doubleClick = (file = launcher()) => new Promise<{ code: number; ms: number }>((ok) => {
    const begun = Date.now();
    const { GIT_CONFIG_GLOBAL: _, ...rest } = env;
    execFile(file, [], { cwd: '/', env: { ...rest, PATH: `${join(base, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin` } }, (error) => ok({ code: error ? Number(error.code) : 0, ms: Date.now() - begun }));
  });

  it('gitworkspaces icon crea GitWorkspaces.app; ripetuto, la aggiorna; --remove elimina solo un\'app creata da GitWorkspaces', async () => {
    const run = start(['icon']);
    expect(await run.code).toBe(0);
    expect(run.out()).toContain(app());
    const text = readFileSync(launcher(), 'utf8');
    expect(text).toContain(`NODE='${process.execPath}'`);
    expect(text).toContain(`CLI='${cli}'`);
    expect(statSync(launcher()).mode & 0o111).toBe(0o111);
    expect(readFileSync(join(app(), 'Contents', 'Resources', 'icon.icns'), 'utf8')).toBe('icona di prova');
    await new Promise<void>((ok, ko) => execFile('/usr/bin/plutil', ['-lint', join(app(), 'Contents', 'Info.plist')], (error) => (error ? ko(error) : ok())));

    writeFileSync(launcher(), 'vecchio');
    writeFileSync(join(app(), 'Contents', 'avanzo'), '');
    expect(await start(['icon']).code).toBe(0);
    expect(readFileSync(launcher(), 'utf8')).toBe(text);
    expect(existsSync(join(app(), 'Contents', 'avanzo'))).toBe(false);
    expect(readdirSync(env.GITWORKSPACES_APPS!)).toEqual(['GitWorkspaces.app']);

    expect(await start(['icon', '--remove']).code).toBe(0);
    expect(existsSync(app())).toBe(false);
    expect(await start(['icon', '--remove']).code).toBe(0);

    // Un'altra app con lo stesso nome, o un collegamento, non si toccano.
    mkdirSync(join(app(), 'Contents'), { recursive: true });
    writeFileSync(join(app(), 'Contents', 'Info.plist'), '<plist/>');
    for (const args of [['icon'], ['icon', '--remove']]) {
      const refused = start(args);
      expect(await refused.code).toBe(1);
      expect(refused.err()).toContain(app());
      expect(readFileSync(join(app(), 'Contents', 'Info.plist'), 'utf8')).toBe('<plist/>');
    }
    rmSync(app(), { recursive: true });
    const elsewhere = join(home, '..', 'altrove');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, app());
    expect(await start(['icon', '--remove']).code).toBe(1);
    expect(existsSync(elsewhere)).toBe(true);
  }, 20_000);

  it('il doppio clic torna subito e il server resta attivo da solo; il secondo apre solo una finestra', async () => {
    script(join(base, 'bin', 'shell-lenta'), `sleep 1; export DAL_PROFILO=sì; exec /bin/sh -c "$2"`);
    env.SHELL = join(base, 'bin', 'shell-lenta');
    expect(await start(['icon']).code).toBe(0);
    const first = await doubleClick();
    expect(first.code).toBe(0);
    expect(first.ms).toBeLessThan(1_000);
    await until(() => lines(opened).length === 1);
    const server = await until(running);
    expect((await session(lines(opened)[0]!)).status).toBe(200);
    expect((await doubleClick()).code).toBe(0);
    await until(() => lines(opened).length === 2);
    expect(running()).toEqual(server);
    expect(alerts()).toEqual([]);
    process.kill(server.pid, 'SIGTERM');
    await until(() => !alive(server.pid));

    const log = readFileSync(join(home, 'server.log'), 'utf8');
    expect(log).toContain(`porta ${server.port}`);
    for (const secret of [server.secret, readFileSync(join(home, 'token'), 'utf8').trim(), ...lines(opened).map((url) => url.split('#c=')[1]!)]) expect(log).not.toContain(secret);
    expect(log).not.toContain('DAL_PROFILO');
    expect(statSync(join(home, 'server.log')).mode & 0o777).toBe(0o600);
  }, 20_000);

  it('il registro non cresce senza limite', async () => {
    expect(await start(['icon']).code).toBe(0);
    mkdirSync(home);
    writeFileSync(join(home, 'server.log'), 'riga vecchia\n'.repeat(200_000));
    await doubleClick();
    await until(running);
    expect(statSync(join(home, 'server.log')).size).toBeLessThan(600_000);
  });

  it('se il node registrato non esiste più, l\'avviatore lo cerca nella shell', async () => {
    const gone = join(home, '..', 'node vecchio');
    cpSync(process.execPath, gone);
    script(join(home, '..', 'con node', 'node'), `exec '${process.execPath}' "$@"`);
    env.SHELL = script(join(base, 'bin', 'shell-nvm'), `echo "Benvenuto"; export PATH="${join(home, '..', 'con node')}:$PATH"; /bin/sh -c "$2"; echo fine`);
    await new Promise<void>((ok, ko) => execFile(gone, [cli, 'icon'], { env }, (error) => (error ? ko(error) : ok())));
    expect(readFileSync(launcher(), 'utf8')).toContain(`NODE='${gone}'`);
    rmSync(gone);
    expect((await doubleClick()).code).toBe(0);
    await until(running);
    expect(alerts()).toEqual([]);
  }, 20_000);

  it('percorsi con spazi, virgolette, apici e accenti', async () => {
    const odd = join(base, `l'app "più" $HOME \`bella\``);
    cpSync(join(base, 'dist'), join(odd, 'dist'), { recursive: true });
    cpSync(join(base, 'assets'), join(odd, 'assets'), { recursive: true });
    cpSync(join(base, 'package.json'), join(odd, 'package.json'));
    env.GITWORKSPACES_APPS = join(odd, 'App');
    expect(await start(['icon'], {}, join(odd, 'dist', 'cli.js')).code).toBe(0);
    expect((await doubleClick()).code).toBe(0);
    await until(running);
    expect(alerts()).toEqual([]);
  });

  it('un errore di avvio si vede in una finestra, con il testo passato come argomento', async () => {
    expect(await start(['icon']).code).toBe(0);
    // Programma spostato o disinstallato: se ne accorge lo script.
    const broken = readFileSync(launcher(), 'utf8').replace(`CLI='${cli}'`, `CLI='${join(base, 'sparito.js')}'`);
    const moved = script(join(home, '..', 'spostato'), broken);
    expect((await doubleClick(moved)).code).toBe(1);
    expect(alerts().join(' ')).toContain('gitworkspaces icon');

    // Errore durante l'avvio: lo mostra il server staccato, che non ha un terminale.
    rmSync(env.TEST_ALERTS!);
    env.SHELL = script(join(base, 'bin', 'shell-git-vecchio'), `export PATH="${join(home, '..', 'vecchio')}:$PATH"; exec /bin/sh -c "$2"`);
    script(join(home, '..', 'vecchio', 'git'), 'echo "git version 2.20.1"');
    expect((await doubleClick()).code).toBe(0);
    await until(() => alerts().length > 1);
    expect(alerts().join(' ')).toContain('2.20.1');
    expect(lines(opened)).toEqual([]);
  }, 20_000);

  it('dall\'icona un aggiornamento rimandato si vede in una finestra', async () => {
    const repo = await slowRepo();
    start([]);
    await slowCommit(await openedUrl(0), repo);
    expect(await start(['--background'], {}, updated).code).toBe(0);
    await until(() => alerts().length > 1);
    expect(alerts().join(' ')).toContain('prossimo avvio');
    await openedUrl(1);
  }, 20_000);
});

describe('pacchetto', () => {
  // I gestori di pacchetti sono script di Node o programmi: mai una shell.
  const run = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => new Promise<string>((ok, ko) => {
    const [file, first] = /\\.[cm]?js$/.test(command) ? [process.execPath, [command]] : [command, []];
    execFile(file!, [...first!, ...args], { ...options, maxBuffer: 16 * 1024 * 1024 }, (error, out, err) => (error ? ko(new Error(`${error.message}\n${out}\n${err}`)) : ok(out)));
  });
  const npm = () => [
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((file) => existsSync(file)) ?? 'npm';

  it('si installa senza rete in una cartella con spazi e si avvia', async () => {
    const place = join(base, 'cartella con spazi');
    mkdirSync(place);
    // La build avviene in una copia: dist/ del progetto può essere in uso. Le dipendenze si leggono e basta.
    const copy = join(base, 'copia');
    const skipped = new Set(['node_modules', 'dist', '.git', '.angular', '.superpowers']);
    cpSync(root, copy, { recursive: true, filter: (path) => !skipped.has(relative(root, path)) });
    symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'), 'junction');
    await run(process.env.npm_execpath?.includes('pnpm') ? process.env.npm_execpath : 'pnpm', ['pack', '--pack-destination', place], { cwd: copy, env: process.env });
    const [archive, ...others] = readdirSync(place);
    expect([archive, others]).toEqual(['gitworkspaces-0.0.1.tgz', []]);

    const target = join(place, 'prova di installazione');
    mkdirSync(target);
    writeFileSync(join(target, 'package.json'), '{"private":true}');
    const isolated = { ...env, npm_config_cache: join(place, 'cache'), npm_config_userconfig: join(place, 'npmrc'), npm_config_update_notifier: 'false' };
    await run(npm(), ['install', '--offline', '--no-audit', '--no-fund', join(place, archive!)], { cwd: target, env: isolated });

    expect(readdirSync(join(target, 'node_modules')).filter((name) => !name.startsWith('.'))).toEqual(['gitworkspaces']);
    const installed = join(target, 'node_modules', 'gitworkspaces');
    const files = readdirSync(installed, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => relative(installed, join(f.parentPath, f.name)).split(sep).join('/'));
    expect(files.filter((file) => !file.startsWith('dist/web/')).sort()).toEqual(['README.md', 'assets/icon.icns', 'dist/cli.js', 'package.json']);
    expect(files.filter((file) => /prototipo|test|src|\.ts$|\.map$/.test(file))).toEqual([]);
    // Le licenze di ciò che è compilato dentro l'interfaccia.
    const licenses = readFileSync(join(installed, 'dist', 'web', '3rdpartylicenses.txt'), 'utf8');
    for (const name of ['@angular/core', '@angular/cdk', 'rxjs']) expect(licenses).toContain(`Package: ${name}\n`);
    expect(readFileSync(join(installed, 'dist', 'cli.js'), 'utf8')).toMatch(/"0\.0\.1\+[0-9a-f]{12}"/);
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    expect([manifest.private, manifest.dependencies]).toEqual([true, {}]);

    const port = await freePort();
    if (IS_WINDOWS) start(['--port', String(port), '--no-open'], {}, join(installed, 'dist', 'cli.js'));
    else children.add(spawn(join(target, 'node_modules', '.bin', 'gitworkspaces'), ['--port', String(port)], { env, cwd: target, stdio: 'ignore' }));
    await until(running, 20_000);
    const page = await fetch(`http://127.0.0.1:${port}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<app-root');
    const main = /src="([^"]+\.js)"/.exec(html)![1];
    expect((await fetch(`http://127.0.0.1:${port}/${main}`)).headers.get('content-type')).toContain('javascript');
    if (IS_MAC) {
      children.add(spawn(join(target, 'node_modules', '.bin', 'gitworkspaces'), ['icon'], { env, cwd: target, stdio: 'ignore' }));
      const image = join(env.GITWORKSPACES_APPS!, 'GitWorkspaces.app', 'Contents', 'Resources', 'icon.icns');
      await until(() => existsSync(image));
      expect(readFileSync(image).subarray(0, 4).toString()).toBe('icns');
    }
  }, 180_000);
});
