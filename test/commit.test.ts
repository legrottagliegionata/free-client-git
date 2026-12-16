import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobLine, Operation, Workspace } from '../shared/api';
import { startServer } from '../server/http/server';
import { repoId } from '../server/workspace/discover';
import { saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

const IS_WINDOWS = process.platform === 'win32';
type Running = Awaited<ReturnType<typeof startServer>>;

let base: string;
let server: Running;
let client: Api;
const repos: TestRepo[] = [];
const extraPaths: string[] = [];

const until = async (check: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condizione non raggiunta in tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
};

async function fresh(opts: { empty?: boolean } = {}): Promise<TestRepo> {
  const repo = await makeRepo(opts);
  repos.push(repo);
  await publish();
  return repo;
}

async function publish(): Promise<void> {
  const ws: Workspace = {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: repos.map((r) => r.path), order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null,
  };
  await saveWorkspaces([ws]);
  expect((await client.put('/api/workspaces', [ws])).status).toBe(200); // svuota la cache delle scoperte
}

const idOf = (path: string) => repoId(path);

async function run(repo: TestRepo | string, operation: unknown, onLine?: (line: any) => boolean | void): Promise<JobLine[]> {
  const path = typeof repo === 'string' ? repo : repo.path;
  return client.lines('/api/run', { ws: 'w1', repo: await idOf(path), operation }, onLine);
}

const last = (lines: JobLine[]) => lines.at(-1) as Extract<JobLine, { type: 'end' }>;

interface Snapshot { head: string | null; index: string; files: Record<string, string> }

function walk(dir: string, prefix: string, found: Record<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(join(dir, entry.name), rel, found);
    else found[rel] = readFileSync(join(dir, entry.name)).toString('latin1');
  }
}

/** HEAD, index e cartella di lavoro: per dimostrare che un'operazione fallita non ha cambiato nulla. */
function snapshot(repo: TestRepo): Snapshot {
  let head: string | null = null;
  try { head = repo.git('rev-parse', '--verify', 'HEAD').trim(); } catch { /* repository vuoto */ }
  const files: Record<string, string> = {};
  walk(repo.path, '', files);
  return { head, index: repo.git('ls-files', '-s', '-z'), files };
}

const staged = (repo: TestRepo) => repo.git('diff', '--cached', '--name-only', '-z').split('\0').filter(Boolean).sort();

beforeAll(async () => {
  await makeRepo(); // prepara l'ambiente isolato
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-commit-')));
  const web = join(base, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  server = await startServer({ port: 0, webDir: web });
  client = await api(server);
});

afterAll(async () => {
  await server.close();
  for (const path of extraPaths) rmSync(path, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
  cleanupFixtures();
});

describe('stage e unstage', () => {
  const names = ['con spazi.txt', 'perché.txt', '-trattino', '[a].txt', ...(IS_WINDOWS ? [] : ['a\ncapo'])];

  it.each(names)('stage e unstage agiscono solo sul file indicato: %j', async (name) => {
    const repo = await fresh();
    repo.write(name, 'uno\n');
    repo.write('a.txt', 'altro\n');
    repo.write('capo', 'altro\n');
    const end = last(await run(repo, { op: 'stage', paths: [name] }));
    expect(end).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual([name]);
    repo.git('add', '-A');
    expect(last(await run(repo, { op: 'unstage', paths: [name] }))).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual(['a.txt', 'capo']);
    expect(readFileSync(join(repo.path, name), 'utf8')).toBe('uno\n');
  });

  it('stage di un file eliminato registra l\'eliminazione', async () => {
    const repo = await fresh();
    repo.commit('due file', { 'x.txt': 'x\n', 'y.txt': 'y\n' });
    rmSync(join(repo.path, 'x.txt'));
    rmSync(join(repo.path, 'y.txt'));
    expect(last(await run(repo, { op: 'stage', paths: ['x.txt'] }))).toMatchObject({ ok: true });
    expect(repo.git('diff', '--cached', '--name-status').trim()).toBe('D\tx.txt');
  });

  it('unstage funziona prima del primo commit', async () => {
    const repo = await fresh({ empty: true });
    repo.write('nuovo.txt', 'n\n');
    repo.write('altro.txt', 'a\n');
    repo.git('add', '-A');
    expect(last(await run(repo, { op: 'unstage', paths: ['nuovo.txt'] }))).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual(['altro.txt']);
  });

  it('un percorso inesistente o ignorato non cambia nulla', async () => {
    const repo = await fresh();
    repo.write('.gitignore', 'ignorato.txt\n');
    repo.write('buono.txt', 'b\n');
    repo.write('ignorato.txt', 'i\n');
    const before = snapshot(repo);
    for (const paths of [['non-esiste.txt'], ['buono.txt', 'non-esiste.txt'], ['buono.txt', 'ignorato.txt']]) {
      const end = last(await run(repo, { op: 'stage', paths }));
      expect(end).toMatchObject({ ok: false, code: 'failed' });
      expect(end.message).toMatch(/stage/);
      expect(end.message).toMatch(/output di git/);
      expect(snapshot(repo)).toEqual(before);
    }
  });

  it('con l\'index bloccato dà "locked" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.write('n.txt', 'n\n');
    const lock = join(repo.path, '.git', 'index.lock');
    writeFileSync(lock, '');
    try {
      const before = snapshot(repo);
      expect(last(await run(repo, { op: 'stage', paths: ['n.txt'] }))).toMatchObject({ ok: false, code: 'locked' });
      expect(snapshot(repo)).toEqual(before);
    } finally { rmSync(lock, { force: true }); }
  });
});

describe('forma delle operazioni', () => {
  const bad: [string, unknown][] = [
    ['operazione sconosciuta', { op: 'distruggi' }],
    ['assente', undefined],
    ['non un oggetto', 'stage'],
    ['paths vuoto', { op: 'stage', paths: [] }],
    ['paths non è un elenco', { op: 'stage', paths: 'a.txt' }],
    ['percorso vuoto', { op: 'unstage', paths: [''] }],
    ['percorso fuori dal repository', { op: 'stage', paths: ['../fuori.txt'] }],
    ['percorso assoluto', { op: 'stage', paths: ['/etc/passwd'] }],
    ['percorso con byte nullo', { op: 'stage', paths: ['a\0b'] }],
    ['campo non previsto', { op: 'stage', paths: ['a.txt'], force: true }],
    ['messaggio vuoto', { op: 'commit', message: '  \n', amend: false }],
    ['amend non booleano', { op: 'commit', message: 'm', amend: 'si' }],
    ['hunk negativo', { op: 'hunk', path: 'a.txt', staged: false, hunk: -1, digest: 'x' }],
    ['hunk frazionario', { op: 'hunk', path: 'a.txt', staged: false, hunk: 0.5, digest: 'x' }],
    ['staged non booleano', { op: 'hunk', path: 'a.txt', staged: 'no', hunk: 0, digest: 'x' }],
    ['push senza sha', { op: 'push', ref: 'refs/heads/main' }],
  ];

  it.each(bad)('%s dà "invalid" e non cambia nulla', async (_name, operation) => {
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    const before = snapshot(repo);
    const reply = await client.post('/api/run', { ws: 'w1', repo: await idOf(repo.path), operation });
    expect(reply.status).toBe(400);
    expect(reply.body.code).toBe('invalid');
    expect(snapshot(repo)).toEqual(before);
  });

  it('le operazioni non ancora disponibili rispondono "invalid" con un messaggio chiaro', async () => {
    const repo = await fresh();
    const before = snapshot(repo);
    for (const operation of [{ op: 'fetch' }, { op: 'pull' }, { op: 'mergetool' }, { op: 'switch', ref: 'refs/heads/main' }]) {
      const lines = await run(repo, operation);
      expect(lines[0]).toMatchObject({ type: 'start' });
      expect(last(lines)).toMatchObject({ ok: false, code: 'invalid', message: 'Questa operazione non è ancora disponibile' });
    }
    expect(snapshot(repo)).toEqual(before);
  });

  it('un repository o un workspace sconosciuto dà 404', async () => {
    expect((await client.post('/api/run', { ws: 'w1', repo: '0123456789abcdef', operation: { op: 'fetch' } })).status).toBe(404);
    expect((await client.post('/api/run', { ws: 'nessuno', repo: '0123456789abcdef', operation: { op: 'fetch' } })).status).toBe(404);
    expect((await client.post('/api/run', { operation: { op: 'fetch' } })).status).toBe(400);
  });
});

const NUMBERED = Array.from({ length: 30 }, (_, i) => `riga ${i + 1}`);
const text = (lines: string[]) => `${lines.join('\n')}\n`;
const edited = (lines: string[]) => lines.map((l, i) => (i === 1 ? 'MODIFICATA 2' : i === 27 ? 'MODIFICATA 28' : l));

async function digestOf(repo: TestRepo, path: string, staged: boolean): Promise<string> {
  const reply = await client.get(`/api/diff?ws=w1&repo=${await idOf(repo.path)}&path=${encodeURIComponent(path)}&staged=${staged}`);
  expect(reply.status).toBe(200);
  return reply.body.digest;
}

describe('blocchi', () => {
  it('hunk mette in stage solo il secondo blocco, e il contrario da stage', async () => {
    const repo = await fresh();
    repo.commit('numeri', { 'n.txt': text(NUMBERED) });
    repo.write('n.txt', text(edited(NUMBERED)));
    const digest = await digestOf(repo, 'n.txt', false);
    expect(last(await run(repo, { op: 'hunk', path: 'n.txt', staged: false, hunk: 1, digest }))).toMatchObject({ ok: true });
    const cached = repo.git('diff', '--cached', '-U0');
    expect(cached).toContain('+MODIFICATA 28');
    expect(cached).not.toContain('MODIFICATA 2\n');
    expect(readFileSync(join(repo.path, 'n.txt'), 'utf8')).toBe(text(edited(NUMBERED)));
    // Ora il primo blocco è ancora da mettere in stage: lo si mette, poi si toglie il secondo.
    repo.git('add', 'n.txt');
    const both = await digestOf(repo, 'n.txt', true);
    expect(last(await run(repo, { op: 'hunk', path: 'n.txt', staged: true, hunk: 1, digest: both }))).toMatchObject({ ok: true });
    const rest = repo.git('diff', '--cached', '-U0');
    expect(rest).toContain('+MODIFICATA 2');
    expect(rest).not.toContain('MODIFICATA 28');
    expect(readFileSync(join(repo.path, 'n.txt'), 'utf8')).toBe(text(edited(NUMBERED)));
  });

  it('hunk funziona anche senza a capo finale e con righe CRLF', async () => {
    const repo = await fresh();
    const crlf = NUMBERED.map((l) => `${l}\r`).join('\n'); // senza a capo finale
    repo.commit('crlf', { 'c.txt': crlf });
    const change = NUMBERED.map((l, i) => (i === 1 ? 'MOD 2' : i === 29 ? 'MOD 30' : l)).map((l) => `${l}\r`).join('\n');
    repo.write('c.txt', change);
    const digest = await digestOf(repo, 'c.txt', false);
    expect(last(await run(repo, { op: 'hunk', path: 'c.txt', staged: false, hunk: 1, digest }))).toMatchObject({ ok: true });
    const blob = repo.git('show', ':c.txt');
    expect(blob).toContain('MOD 30\r');
    expect(blob).toContain('riga 2\r');
    expect(blob.endsWith('MOD 30\r')).toBe(true);
  });

  it('hunk su un file non tracciato lo mette in stage', async () => {
    const repo = await fresh();
    repo.write('nuovo.txt', 'a\nb\n');
    const digest = await digestOf(repo, 'nuovo.txt', false);
    expect(last(await run(repo, { op: 'hunk', path: 'nuovo.txt', staged: false, hunk: 0, digest }))).toMatchObject({ ok: true });
    expect(repo.git('show', ':nuovo.txt')).toBe('a\nb\n');
  });

  it('hunk su un diff con hunkable false dà "invalid" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.commit('base', { 'latin.txt': 'uno\n', 'cambia': 'testo\n', 'conflitto.txt': 'base\n' });
    // ISO-8859-1
    writeFileSync(join(repo.path, 'latin.txt'), Buffer.from('caff\xe8\n', 'latin1'));
    const cases: { path: string; prepare?: () => void }[] = [{ path: 'latin.txt' }];
    if (!IS_WINDOWS) {
      rmSync(join(repo.path, 'cambia'));
      symlinkSync('latin.txt', join(repo.path, 'cambia'));
      cases.push({ path: 'cambia' });
    }
    // conflitto
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'conflitto.txt': 'altro\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'conflitto.txt': 'principale\n' });
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    cases.push({ path: 'conflitto.txt' });

    const before = snapshot(repo);
    for (const { path } of cases) {
      const digest = await digestOf(repo, path, false);
      const end = last(await run(repo, { op: 'hunk', path, staged: false, hunk: 0, digest }));
      expect(end, path).toMatchObject({ ok: false, code: 'invalid' });
      expect(end.message).toMatch(/blocchi/);
      expect(snapshot(repo), path).toEqual(before);
    }
  });

  it('hunk con un blocco inesistente dà "invalid" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.commit('numeri', { 'n.txt': text(NUMBERED) });
    repo.write('n.txt', text(edited(NUMBERED)));
    const digest = await digestOf(repo, 'n.txt', false);
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'hunk', path: 'n.txt', staged: false, hunk: 7, digest }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('hunk con digest superato dà "stale" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.commit('numeri', { 'n.txt': text(NUMBERED) });
    repo.write('n.txt', text(edited(NUMBERED)));
    const digest = await digestOf(repo, 'n.txt', false);
    repo.write('n.txt', text(edited(NUMBERED)).replace('riga 10', 'riga dieci'));
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'hunk', path: 'n.txt', staged: false, hunk: 0, digest }))).toMatchObject({ ok: false, code: 'stale' });
    expect(snapshot(repo)).toEqual(before);
  });
});

describe('commit', () => {
  it('il messaggio conserva una riga che inizia con #', async () => {
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const message = 'Titolo\n\n# non è un commento\ncorpo\n';
    const end = last(await run(repo, { op: 'commit', message, amend: false }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toMatch(/^Commit creato: [0-9a-f]{7,}$/);
    expect(repo.git('log', '-1', '--format=%B').trimEnd()).toBe(message.trimEnd());
    expect(end.message.endsWith(repo.git('rev-parse', '--short', 'HEAD').trim())).toBe(true);
  });

  it('amend cambia il messaggio e conserva l\'autore', async () => {
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    repo.git('-c', 'user.name=Altra Persona', '-c', 'user.email=altra@example.com', 'commit', '-q', '-m', 'vecchio');
    const before = repo.git('rev-parse', 'HEAD').trim();
    const end = last(await run(repo, { op: 'commit', message: 'nuovo messaggio', amend: true }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toMatch(/^Commit corretto: /);
    expect(repo.git('rev-parse', 'HEAD').trim()).not.toBe(before);
    expect(repo.git('log', '-1', '--format=%an <%ae>|%s').trim()).toBe('Altra Persona <altra@example.com>|nuovo messaggio');
    expect(repo.git('rev-list', '--count', 'HEAD').trim()).toBe('2');
  });

  it('primo commit in un repository vuoto', async () => {
    const repo = await fresh({ empty: true });
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    expect(last(await run(repo, { op: 'commit', message: 'primo', amend: false }))).toMatchObject({ ok: true });
    expect(repo.git('log', '--format=%s').trim()).toBe('primo');
  });

  it('senza nulla in stage dà "invalid" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    const before = snapshot(repo);
    const end = last(await run(repo, { op: 'commit', message: 'vuoto', amend: false }));
    expect(end).toMatchObject({ ok: false, code: 'invalid', message: 'Non c\'è nulla in stage' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('amend senza alcun commit dà "invalid" e non cambia nulla', async () => {
    const repo = await fresh({ empty: true });
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'commit', message: 'x', amend: true }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('senza identità dà "invalid", spiega cosa configurare e non cambia nulla', async () => {
    const repo = await fresh();
    repo.git('config', '--unset', 'user.name');
    repo.git('config', '--unset', 'user.email');
    repo.git('config', 'user.useConfigOnly', 'true');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    const end = last(await run(repo, { op: 'commit', message: 'x', amend: false }));
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toMatch(/user\.name/);
    expect(end.message).toMatch(/user\.email/);
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('una firma che fallisce dà "auth" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.git('config', 'commit.gpgsign', 'true');
    repo.git('config', 'gpg.program', 'false');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'commit', message: 'x', amend: false }))).toMatchObject({ ok: false, code: 'auth' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('durante un merge un commit normale lo conclude', async () => {
    const repo = await fresh();
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'o.txt': 'o\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'p.txt': 'p\n' });
    repo.git('merge', '--no-commit', '--no-ff', 'altro');
    expect(existsSync(join(repo.path, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(last(await run(repo, { op: 'commit', message: 'concludi', amend: false }))).toMatchObject({ ok: true });
    expect(repo.git('rev-list', '--parents', '-n1', 'HEAD').trim().split(' ')).toHaveLength(3);
    expect(existsSync(join(repo.path, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('durante un merge amend dà "invalid"', async () => {
    const repo = await fresh();
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'o.txt': 'o\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'p.txt': 'p\n' });
    repo.git('merge', '--no-commit', '--no-ff', 'altro');
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'commit', message: 'x', amend: true }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(snapshot(repo)).toEqual(before);
  });
});

function hook(repo: TestRepo, name: string, body: string): void {
  const dir = join(repo.path, '.git', 'hooks');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

describe.skipIf(IS_WINDOWS)('hook, annullamento e coda', () => {
  it('gli hook ricevono l\'ambiente dell\'utente', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'git add \'*.txt\'');
    repo.write('uno.txt', '1\n');
    repo.write('due.txt', '2\n');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    expect(last(await run(repo, { op: 'commit', message: 'con hook', amend: false }))).toMatchObject({ ok: true });
    expect(repo.git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort()).toEqual(['a.txt', 'due.txt', 'uno.txt']);
  });

  it('un hook che fallisce dà "failed"; il suo output arriva prima di end; HEAD è invariato', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'echo "controllo-fallito" >&2; exit 1');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    const lines = await run(repo, { op: 'commit', message: 'x', amend: false });
    const end = last(lines);
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toMatch(/hook/);
    const output = lines.filter((l): l is Extract<JobLine, { type: 'output' }> => l.type === 'output');
    expect(output.map((l) => l.text).join('')).toContain('controllo-fallito');
    expect(lines.indexOf(output[0]!)).toBeLessThan(lines.length - 1);
    expect(snapshot(repo)).toEqual(before);
  });

  it('cancel durante un hook lento dà "cancelled"; HEAD è invariato', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'echo avviato >&2; sleep 30');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    let job = '';
    const lines = await run(repo, { op: 'commit', message: 'x', amend: false }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('avviato')) {
        void client.post('/api/cancel', { job });
      }
    });
    expect(last(lines)).toMatchObject({ ok: false, code: 'cancelled' });
    expect(snapshot(repo)).toEqual(before);
    expect(existsSync(join(repo.path, '.git', 'index.lock'))).toBe(false);
    await until(() => server.jobs() === 0);
  });

  it('un\'operazione annullata mentre è in coda non parte mai, e quella fallita non blocca la successiva', async () => {
    const repo = await fresh();
    const log = join(repo.path, '.git', 'giri.log');
    hook(repo, 'pre-commit', `echo giro >> "${log}"; sleep 1`);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let first = '';
    const running = run(repo, { op: 'commit', message: 'primo', amend: false }, (line) => { if (line.type === 'start') first = line.job; });
    await until(() => first !== '' && existsSync(log));
    let queued = '';
    const waiting = run(repo, { op: 'commit', message: 'secondo', amend: true }, (line) => { if (line.type === 'start') queued = line.job; });
    await until(() => queued !== '');
    expect(server.jobs()).toBe(2);
    expect((await client.post('/api/cancel', { job: queued })).body).toEqual({ cancelled: true });
    expect(last(await waiting)).toMatchObject({ ok: false, code: 'cancelled' });
    // Un'operazione che fallisce (nulla in stage) non impedisce a quella dopo di partire.
    const failing = await run(repo, { op: 'commit', message: 'terzo', amend: false });
    expect(last(failing)).toMatchObject({ ok: false, code: 'invalid' });
    expect(last(await running)).toMatchObject({ ok: true });
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(repo.git('log', '--format=%s').trim().split('\n')).toEqual(['primo', 'iniziale']);
    await until(() => server.jobs() === 0);
  });

  it('cancel di un lavoro sconosciuto o già finito non fa nulla', async () => {
    const repo = await fresh();
    let job = '';
    await run(repo, { op: 'fetch' }, (line) => { if (line.type === 'start') job = line.job; });
    expect((await client.post('/api/cancel', { job })).body).toEqual({ cancelled: false });
    expect((await client.post('/api/cancel', { job: 'x' })).body).toEqual({ cancelled: false });
    expect((await client.post('/api/cancel', {})).body).toEqual({ cancelled: false });
  });

  it('due operazioni sullo stesso repository, o su un suo worktree, non si sovrappongono', async () => {
    const repo = await fresh();
    const other = join(base, `wt-${Math.random().toString(36).slice(2)}`);
    extraPaths.push(other);
    repo.git('worktree', 'add', '-q', '-b', 'altro', other);
    await publish();
    const log = join(repo.path, '.git', 'sovrapposizioni.log');
    hook(repo, 'pre-commit', `echo inizio >> "${log}"; sleep 0.5; echo fine >> "${log}"`);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    writeFileSync(join(other, 'b.txt'), 'b\n');
    repo.git('-C', other, 'add', 'b.txt');
    const results = await Promise.all([
      run(repo, { op: 'commit', message: 'principale', amend: false }),
      run(other, { op: 'commit', message: 'worktree', amend: false }),
      run(repo, { op: 'commit', message: 'ancora', amend: true }),
    ]);
    // Le tre sono in coda: alcune possono fallire per ragioni loro (amend prima del commit), ma non si sovrappongono.
    expect(results.filter((r) => last(r).ok).length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['inizio', 'fine', 'inizio', 'fine', 'inizio', 'fine'].slice(0, readFileSync(log, 'utf8').trim().split('\n').length));
  });

  it('chiudere la connessione non interrompe l\'operazione', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'sleep 1');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const head = repo.git('rev-parse', 'HEAD').trim();
    await run(repo, { op: 'commit', message: 'continua', amend: false }, () => true); // chiude alla prima riga (start)
    expect(server.jobs()).toBe(1);
    await until(() => server.jobs() === 0);
    expect(repo.git('rev-parse', 'HEAD').trim()).not.toBe(head);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('continua');
  });

  it('dopo un\'operazione arriva "changed" per il repository e per il suo worktree', async () => {
    const repo = await fresh();
    const other = join(base, `wt-${Math.random().toString(36).slice(2)}`);
    extraPaths.push(other);
    repo.git('worktree', 'add', '-q', '-b', 'evento', other);
    await publish();
    const seen: string[] = [];
    const listening = client.lines('/api/events', undefined, (line) => { if (line.type === 'changed') seen.push(line.repo); return seen.length >= 2 && new Set(seen).size >= 2; });
    await until(() => server.windows() >= 1);
    repo.write('n.txt', 'n\n');
    await run(repo, { op: 'stage', paths: ['n.txt'] });
    await listening;
    expect(new Set(seen)).toEqual(new Set([await idOf(repo.path), await idOf(other)]));
  });
});

describe('chiusura', () => {
  it.skipIf(IS_WINDOWS)('close() interrompe i lavori in corso e aspetta che finiscano', async () => {
    const own = await startServer({ port: 0, webDir: join(base, 'web') });
    const mine = await api(own);
    const repo = await fresh();
    hook(repo, 'pre-commit', 'echo avviato >&2; sleep 30');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    const done = mine.lines('/api/run', { ws: 'w1', repo: await idOf(repo.path), operation: { op: 'commit', message: 'x', amend: false } }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato')) { void own.close(); }
    });
    const lines = await done;
    expect(last(lines)).toMatchObject({ ok: false, code: 'cancelled' });
    await until(() => own.jobs() === 0);
    expect(snapshot(repo)).toEqual(before);
  });
});
