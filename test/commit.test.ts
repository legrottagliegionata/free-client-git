import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiffView, JobLine, Operation, RepoStatus, Workspace } from '../shared/api';
import { stopTimes } from '../server/git/run';
import { startServer } from '../server/http/server';
import { repoId } from '../server/workspace/discover';
import { saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, waitFor, type TestRepo } from './fixtures';

const IS_WINDOWS = process.platform === 'win32';
type Running = Awaited<ReturnType<typeof startServer>>;

let base: string;
let server: Running;
let client: Api;
let latest = ''; // repository della prova in corso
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
  latest = repo.path;
  await publish();
  return repo;
}

/** Il workspace contiene solo il repository della prova in corso: con tutti i precedenti la scoperta rallenta a ogni prova. */
async function publish(): Promise<void> {
  const ws: Workspace = {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: [latest], order: [], favorites: [],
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

  describe('solo il contenuto che l\'utente ha visto', () => {
    const listed = async (repo: TestRepo) => Object.fromEntries(((await client.lines(`/api/status?ws=w1&repo=${await idOf(repo.path)}`))[0] as RepoStatus).files.map((f) => [f.path, f.mark!]));
    const shown = async (repo: TestRepo, path: string, isStaged = false) => ((await client.get(`/api/diff?ws=w1&repo=${await idOf(repo.path)}&staged=${isStaged}&path=${encodeURIComponent(path)}`)).body as DiffView).digest;
    const index = (repo: TestRepo, path: string) => repo.git('show', `:${path}`);

    it('un file riscritto dopo che se ne erano viste le differenze non va in stage; gli altri sì, e lo si dice', async () => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
      for (const f of ['a', 'b', 'c']) repo.write(`${f}.txt`, `visto ${f}\n`);
      const marks = await listed(repo);
      const digest = await shown(repo, 'a.txt');
      repo.write('a.txt', 'testo di un agente\n');
      repo.write('b.txt', 'altro b\n'); // come prima, solo il segno lo sa
      const seen = [{ path: 'a.txt', digest }, { path: 'b.txt', mark: marks['b.txt'] }, { path: 'c.txt', mark: marks['c.txt'] }];
      const end = last(await run(repo, { op: 'stage', paths: ['a.txt', 'b.txt', 'c.txt'], seen }));
      expect(end).toMatchObject({ ok: true, check: true, files: ['a.txt', 'b.txt'], message: expect.stringMatching(/File messo in stage.*cambiati dopo che li hai visti/) });
      expect(staged(repo)).toEqual(['c.txt']);
      const again = last(await run(repo, { op: 'stage', paths: ['a.txt'], seen: [{ path: 'a.txt', digest }] }));
      expect(again).toEqual({ type: 'end', ok: false, code: 'stale', files: ['a.txt'], message: 'È cambiato dopo che l\'hai visto: controllalo e riprova' });
      expect(last(await run(repo, { op: 'stage', paths: ['a.txt'], seen: [{ path: 'a.txt', digest: await shown(repo, 'a.txt') }] }))).toEqual({ type: 'end', ok: true, message: 'File messo in stage' });
      expect(index(repo, 'a.txt')).toBe('testo di un agente\n');
    });

    it('vale per file nuovi, eliminati e rinominati, e per nomi con spazi e accenti', async () => {
      const repo = await fresh();
      repo.commit('base', { 'via.txt': 'v\n', 'perché no.txt': 'p\n' });
      rmSync(join(repo.path, 'via.txt'));
      repo.write('perché no.txt', 'visto\n');
      repo.write('nuovo.txt', 'n\n');
      const marks = await listed(repo);
      const all = Object.entries(marks).map(([path, mark]) => ({ path, mark }));
      repo.write('via.txt', 'tornato\n');
      repo.write('nuovo.txt', 'm\n');
      expect(last(await run(repo, { op: 'stage', paths: all.map((f) => f.path), seen: all }))).toMatchObject({ ok: true, check: true, files: expect.arrayContaining(['nuovo.txt', 'via.txt']) });
      expect(staged(repo)).toEqual(['perché no.txt']);
    });

    it('per mettere in stage conta il file, per togliere conta ciò che è in stage: ognuno si confronta con ciò che si vedeva', async () => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n' });
      repo.write('a.txt', 'mio\n');
      const before = await listed(repo);
      repo.git('add', 'a.txt');
      expect(last(await run(repo, { op: 'stage', paths: ['a.txt'], seen: [{ path: 'a.txt', mark: before['a.txt'] }] }))).toMatchObject({ ok: true });
      expect(index(repo, 'a.txt')).toBe('mio\n');
      const marks = await listed(repo);
      const digest = await shown(repo, 'a.txt', true);
      repo.write('a.txt', 'scritto da un agente\n'); // per togliere dallo stage conta solo lo stage
      expect(last(await run(repo, { op: 'unstage', paths: ['a.txt'], seen: [{ path: 'a.txt', mark: marks['a.txt'] }] }))).toMatchObject({ ok: true });
      repo.git('add', 'a.txt');
      for (const seen of [{ path: 'a.txt', mark: marks['a.txt'] }, { path: 'a.txt', digest }]) {
        expect(last(await run(repo, { op: 'unstage', paths: ['a.txt'], seen: [seen] }))).toMatchObject({ ok: false, code: 'stale', files: ['a.txt'] });
      }
      expect(staged(repo)).toEqual(['a.txt']);
    });

    it('un file in stage come eliminato ma ancora sul disco, o ricreato, si toglie dallo stage e ci si rimette', async () => {
      const repo = await fresh();
      repo.commit('base', { '.env': 'x\n', 'build.log': 'y\n' });
      repo.git('rm', '-q', '--cached', '.env');
      repo.git('rm', '-q', 'build.log');
      repo.write('build.log', 'ricreato\n');
      const files = async () => ((await client.lines(`/api/status?ws=w1&repo=${await idOf(repo.path)}`))[0] as RepoStatus).files;
      const rows = await files();
      expect(rows.map((f) => f.index + f.worktree).sort()).toEqual(['??', '??', 'D.', 'D.']);
      const of = (index: string) => rows.filter((f) => f.index === index).map(({ path, mark }) => ({ path, mark }));
      expect(last(await run(repo, { op: 'unstage', paths: ['.env', 'build.log'], seen: of('D') }))).toEqual({ type: 'end', ok: true, message: '2 file tolti dallo stage' });
      expect(staged(repo)).toEqual([]);
      repo.git('rm', '-q', '--cached', '.env', 'build.log');
      expect(last(await run(repo, { op: 'stage', paths: ['.env', 'build.log'], seen: of('?') }))).toMatchObject({ ok: true });
      expect(staged(repo)).toEqual(['build.log']);
    });

    it('un conflitto comparso nel frattempo non si risolve mettendo il file in stage', async () => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n' });
      repo.git('switch', '-q', '-c', 'altro');
      repo.git('rm', '-q', 'a.txt');
      repo.git('commit', '-q', '-m', 'via');
      repo.git('switch', '-q', 'main');
      repo.write('a.txt', 'mio\n');
      const mark = (await listed(repo))['a.txt'];
      repo.git('commit', '-q', '-a', '-m', 'mio');
      try { repo.git('merge', '-q', 'altro'); } catch { /* il conflitto è voluto */ }
      expect(last(await run(repo, { op: 'stage', paths: ['a.txt'], seen: [{ path: 'a.txt', mark }] }))).toMatchObject({ ok: false, code: 'stale' });
      expect(repo.git('ls-files', '-u')).not.toBe('');
    });

    it.skipIf(IS_WINDOWS).each(['mark', 'digest'] as const)('un file che cambia mentre git lo sta aggiungendo torna com\'era in stage, e lo si dice (%s)', async (how) => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n', '.gitattributes': 'a.txt filter=agente\nnuovo.txt filter=agente\n' });
      repo.write('a.txt', 'in stage\n');
      repo.git('add', 'a.txt');
      for (const f of ['a', 'b', 'nuovo']) repo.write(`${f}.txt`, `visto ${f}\n`);
      // git add passa il file da questo filtro: un agente lo riscrive proprio allora.
      const filter = join(repo.path, '.git', 'agente');
      writeFileSync(filter, '#!/bin/sh\necho agente > "$1"\ncat "$1"\n', { mode: 0o755 });
      const marks = await listed(repo);
      const seen: unknown[] = ['a.txt', 'b.txt', 'nuovo.txt'].map((path) => ({ path, mark: marks[path] }));
      if (how === 'digest') seen[0] = { path: 'a.txt', digest: await shown(repo, 'a.txt') };
      repo.git('config', 'filter.agente.clean', `'${filter}' %f`);
      const end = last(await run(repo, { op: 'stage', paths: ['a.txt', 'b.txt', 'nuovo.txt'], seen }));
      expect(end).toMatchObject({ ok: true, check: true, files: ['a.txt', 'nuovo.txt'], message: expect.stringMatching(/^File messo in stage, 2 no\./) });
      expect([staged(repo), index(repo, 'a.txt'), index(repo, 'b.txt')]).toEqual([['a.txt', 'b.txt'], 'in stage\n', 'visto b\n']);
      writeFileSync(join(repo.path, 'nuovo.txt'), 'ancora\n');
      const only = last(await run(repo, { op: 'stage', paths: ['nuovo.txt'], seen: [{ path: 'nuovo.txt', mark: (await listed(repo))['nuovo.txt'] }] }));
      expect([only, staged(repo)]).toEqual([{ type: 'end', ok: false, code: 'stale', files: ['nuovo.txt'], message: 'È cambiato dopo che l\'hai visto: controllalo e riprova' }, ['a.txt', 'b.txt']]);
    });

    it.skipIf(IS_WINDOWS).each([['libero dopo un po\'', 0.7], ['occupato a lungo', 4]])('se per rimettere ciò che c\'era l\'indice è %s', async (_name, secs) => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n', '.gitattributes': 'a.txt filter=agente\n' });
      repo.write('a.txt', 'visto\n');
      const filter = join(repo.path, '.git', 'agente');
      writeFileSync(filter, '#!/bin/sh\necho agente > "$1"\ncat "$1"\n', { mode: 0o755 });
      const marks = await listed(repo);
      repo.git('config', 'filter.agente.clean', `'${filter}' %f`);
      // Appena git add ha scritto l'indice, un altro programma lo prende.
      const lock = join(repo.path, '.git', 'index.lock');
      hook(repo, 'post-index-change', `[ -f .git/gia ] && exit 0\ngit diff --cached --quiet -- a.txt && exit 0\n: > .git/gia\n: > '${lock}'\n(sleep ${secs}; rm -f '${lock}') >/dev/null 2>&1 &`);
      const start = performance.now();
      const end = last(await run(repo, { op: 'stage', paths: ['a.txt'], seen: [{ path: 'a.txt', mark: marks['a.txt'] }] }));
      if (secs < 2) expect([end.ok, end.code, end.files, index(repo, 'a.txt')]).toEqual([false, 'stale', ['a.txt'], 'a\n']);
      else {
        // Il testo nuovo è rimasto in stage: dire "non messo in stage", o solo "riprova", sarebbe falso.
        expect([end.ok, end.check, end.files, index(repo, 'a.txt')]).toEqual([false, true, ['a.txt'], 'agente\n']);
        expect(end.message).toMatch(/in stage c'è un testo che non hai visto.*prima del commit/i);
        expect(performance.now() - start).toBeLessThan(4_000);
      }
    }, 15_000);

    it('un file riscritto uguale, come fa un editor che salva, non si rifiuta; con la data rimessa com\'era si vede lo stesso che è cambiato', async () => {
      const repo = await fresh();
      repo.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n' });
      for (const f of ['a', 'b']) repo.write(`${f}.txt`, `visto ${f}\n`);
      const marks = await listed(repo);
      const { atime, mtime } = statSync(join(repo.path, 'b.txt'));
      await new Promise((ok) => setTimeout(ok, 100)); // i contenuti si leggono dopo aver risposto
      repo.write('a.txt', 'visto a\n');
      repo.write('b.txt', 'visto B\n');
      utimesSync(join(repo.path, 'b.txt'), atime, mtime);
      const end = last(await run(repo, { op: 'stage', paths: ['a.txt', 'b.txt'], seen: ['a.txt', 'b.txt'].map((path) => ({ path, mark: marks[path] })) }));
      expect([end.ok, end.files, staged(repo)]).toEqual([true, ['b.txt'], ['a.txt']]);
    });

    it('di una rinomina si tolgono tutti e due i nomi, o nessuno', async () => {
      const repo = await fresh();
      repo.commit('base', { 'vecchio.txt': 'uno\ndue\ntre\nquattro\n' });
      repo.git('mv', 'vecchio.txt', 'nuovo.txt');
      const marks = await listed(repo);
      const seen = [{ path: 'nuovo.txt', old: 'vecchio.txt', mark: marks['nuovo.txt'] }];
      repo.write('nuovo.txt', 'uno\ndue\ntre\nquattro\ncinque\n');
      repo.git('add', 'nuovo.txt');
      const both = { op: 'unstage', paths: ['nuovo.txt', 'vecchio.txt'] };
      expect(last(await run(repo, { ...both, seen }))).toMatchObject({ ok: false, code: 'stale', files: ['nuovo.txt'] });
      expect(staged(repo)).toEqual(['nuovo.txt']);
      const now = await listed(repo);
      expect(last(await run(repo, { ...both, seen: [{ ...seen[0], mark: now['nuovo.txt'] }] }))).toMatchObject({ ok: true });
      expect(staged(repo)).toEqual([]);
    });

    it('la forma di "seen" si controlla, e ogni percorso deve averlo', async () => {
      const repo = await fresh();
      repo.write('a.txt', 'a\n');
      for (const seen of [1, {}, [], ['a.txt'], [{ path: 'a.txt' }], [{ path: 'b.txt', mark: 'x' }], [{ path: 'a.txt', mark: 1 }], [{ path: '../a.txt', mark: 'x' }], [{ path: 'a.txt', mark: 'x', altro: 1 }]]) {
        expect((await client.post('/api/run', { ws: 'w1', repo: await idOf(repo.path), operation: { op: 'stage', paths: ['a.txt'], seen } })).status, JSON.stringify(seen)).toBe(400);
      }
      expect(staged(repo)).toEqual([]);
    });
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


// Un file di 10 blocchi identici da 8 righe: il contesto non permette a git di capire dove applicare un blocco senza i numeri di riga giusti.
const BLOCK = Array.from({ length: 8 }, (_, i) => `r${i + 1}`);
const REPEATED = Array.from({ length: 10 }, () => BLOCK).flat();
interface Edit { at: number; remove: number; insert: string[] }

/** Applica a mano un sottoinsieme di modifiche, dall'ultima alla prima: l'atteso non passa da git. */
function applyEdits(lines: string[], edits: Edit[]): string[] {
  const out = [...lines];
  for (const e of [...edits].sort((a, b) => b.at - a.at)) out.splice(e.at, e.remove, ...e.insert);
  return out;
}

const SCENARIOS: Record<string, Edit[]> = {
  'inserimenti e modifiche prima del blocco': [
    { at: 0, remove: 0, insert: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8'] },
    { at: 9, remove: 1, insert: ['MODIFICATA'] },
    { at: 33, remove: 0, insert: ['nuova'] },
    { at: 50, remove: 3, insert: [] },
    { at: 80, remove: 0, insert: ['coda 1', 'coda 2'] },
  ],
  'cancellazioni prima del blocco, in testa e in coda': [
    { at: 0, remove: 2, insert: [] },
    { at: 18, remove: 0, insert: ['x', 'y', 'z'] },
    { at: 41, remove: 1, insert: ['MOD'] },
    { at: 60, remove: 4, insert: [] },
    { at: 78, remove: 2, insert: [] },
  ],
};

describe('blocchi sulle righe giuste', () => {
  for (const [name, edits] of Object.entries(SCENARIOS)) {
    it(`ogni blocco, messo in stage e tolto dallo stage da solo: ${name}`, async () => {
      const repo = await fresh();
      repo.commit('ripetuto', { 'r.txt': text(REPEATED) });
      const working = applyEdits(REPEATED, edits);
      for (let k = 0; k < edits.length; k++) {
        // Messa in stage: l'index diventa la base più la sola modifica k.
        repo.write('r.txt', text(working));
        repo.git('reset', '-q');
        let digest = await digestOf(repo, 'r.txt', false);
        expect(last(await run(repo, { op: 'hunk', path: 'r.txt', staged: false, hunk: k, digest }))).toMatchObject({ ok: true });
        expect(repo.git('show', ':r.txt'), `stage ${k}`).toBe(text(applyEdits(REPEATED, [edits[k]!])));
        expect(readFileSync(join(repo.path, 'r.txt'), 'utf8')).toBe(text(working));
        // Tolta dallo stage: l'index parte da tutto e perde la sola modifica k.
        repo.git('add', 'r.txt');
        digest = await digestOf(repo, 'r.txt', true);
        expect(last(await run(repo, { op: 'hunk', path: 'r.txt', staged: true, hunk: k, digest }))).toMatchObject({ ok: true });
        expect(repo.git('show', ':r.txt'), `unstage ${k}`).toBe(text(applyEdits(REPEATED, edits.filter((_, i) => i !== k))));
        expect(readFileSync(join(repo.path, 'r.txt'), 'utf8')).toBe(text(working));
      }
    });
  }

  it('un file non tracciato si mette in stage con git add: il filtro di fine riga si applica', async () => {
    const repo = await fresh();
    repo.git('config', 'core.autocrlf', 'true');
    writeFileSync(join(repo.path, 'win.txt'), 'uno\r\ndue\r\n');
    const digest = await digestOf(repo, 'win.txt', false);
    expect(last(await run(repo, { op: 'hunk', path: 'win.txt', staged: false, hunk: 0, digest }))).toMatchObject({ ok: true });
    expect(repo.git('cat-file', '-p', ':win.txt')).toBe('uno\ndue\n');
  });

  it.skipIf(IS_WINDOWS)('un file non tracciato passa dal filtro clean', async () => {
    const repo = await fresh();
    repo.git('config', 'filter.maius.clean', 'tr a-z A-Z');
    repo.git('config', 'filter.maius.smudge', 'cat');
    repo.write('.gitattributes', '*.up filter=maius\n');
    repo.write('f.up', 'ciao\n');
    const digest = await digestOf(repo, 'f.up', false);
    expect(last(await run(repo, { op: 'hunk', path: 'f.up', staged: false, hunk: 0, digest }))).toMatchObject({ ok: true });
    expect(repo.git('cat-file', '-p', ':f.up')).toBe('CIAO\n');
  });

  it('un file tracciato con autocrlf mette in stage il contenuto convertito', async () => {
    const repo = await fresh();
    repo.git('config', 'core.autocrlf', 'true');
    const base = NUMBERED.map((l) => `${l}\r\n`).join('');
    writeFileSync(join(repo.path, 'w.txt'), base);
    repo.git('add', 'w.txt');
    repo.git('commit', '-q', '-m', 'crlf');
    writeFileSync(join(repo.path, 'w.txt'), edited(NUMBERED).map((l) => `${l}\r\n`).join(''));
    const digest = await digestOf(repo, 'w.txt', false);
    expect(last(await run(repo, { op: 'hunk', path: 'w.txt', staged: false, hunk: 1, digest }))).toMatchObject({ ok: true });
    const blob = repo.git('cat-file', '-p', ':w.txt');
    expect(blob).not.toContain('\r');
    expect(blob).toContain('MODIFICATA 28\n');
    expect(blob).toContain('riga 2\n');
  });

  it.skipIf(IS_WINDOWS)('un file tracciato con filtro clean mette in stage il contenuto filtrato', async () => {
    const repo = await fresh();
    repo.git('config', 'filter.maius.clean', 'tr a-z A-Z');
    repo.git('config', 'filter.maius.smudge', 'cat');
    repo.write('.gitattributes', '*.up filter=maius\n');
    repo.write('f.up', text(NUMBERED));
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'filtrato');
    repo.write('f.up', text(edited(NUMBERED)));
    const digest = await digestOf(repo, 'f.up', false);
    expect(last(await run(repo, { op: 'hunk', path: 'f.up', staged: false, hunk: 1, digest }))).toMatchObject({ ok: true });
    expect(repo.git('cat-file', '-p', ':f.up')).toBe(text(NUMBERED.map((l, i) => (i === 27 ? 'MODIFICATA 28' : l))).toUpperCase());
  });

  it.skipIf(IS_WINDOWS)('il cambio di modo non segue il blocco, né in stage né fuori', async () => {
    const repo = await fresh();
    repo.commit('numeri', { 'm.sh': text(NUMBERED) });
    chmodSync(join(repo.path, 'm.sh'), 0o755);
    repo.write('m.sh', text(edited(NUMBERED)));
    let digest = await digestOf(repo, 'm.sh', false);
    expect(last(await run(repo, { op: 'hunk', path: 'm.sh', staged: false, hunk: 1, digest }))).toMatchObject({ ok: true });
    expect(repo.git('ls-files', '-s', 'm.sh')).toMatch(/^100644 /);
    expect(repo.git('show', ':m.sh')).toContain('MODIFICATA 28');
    repo.git('add', 'm.sh'); // ora l'index ha anche il modo 755
    digest = await digestOf(repo, 'm.sh', true);
    expect(last(await run(repo, { op: 'hunk', path: 'm.sh', staged: true, hunk: 1, digest }))).toMatchObject({ ok: true });
    expect(repo.git('ls-files', '-s', 'm.sh')).toMatch(/^100755 /);
    expect(repo.git('show', ':m.sh')).not.toContain('MODIFICATA 28');
  });
});

describe('commit', () => {
  it.skipIf(IS_WINDOWS).each([false, true])('un commit con file che un hook ha aggiunto lo dice, e li elenca (amend: %s)', async (amend) => {
    const repo = await fresh();
    repo.commit('prima', { 'vecchio.txt': 'v\n' });
    repo.write('mio.txt', 'm\n');
    repo.write('altro lavoro.txt', 'non ancora\n');
    repo.git('add', 'mio.txt');
    hook(repo, 'pre-commit', 'git add -A');
    const end = last(await run(repo, { op: 'commit', message: 'mio', amend }));
    expect(end).toMatchObject({ ok: true, check: true, files: ['altro lavoro.txt'], message: expect.stringMatching(/1 file che non avevi scelto.*un hook/) });
    // Un hook che riscrive solo i file scelti non c'entra.
    hook(repo, 'pre-commit', 'echo formattato > mio.txt; git add mio.txt');
    repo.write('mio.txt', 'x\n');
    repo.git('add', 'mio.txt');
    const clean = last(await run(repo, { op: 'commit', message: 'ancora', amend }));
    expect([clean.ok, clean.check, clean.files]).toEqual([true, undefined, undefined]);
  });

  describe('si registra solo ciò che l\'utente ha visto', () => {
    /** Ciò che mostra l'interfaccia: lo stato letto adesso. */
    const seen = async (repo: TestRepo) => {
      const { head, branch, pending, staged: mark } = (await client.lines(`/api/status?ws=w1&repo=${await idOf(repo.path)}`))[0] as RepoStatus;
      return { head, branch, pending, staged: mark ?? null };
    };
    const commit = async (repo: TestRepo, view: unknown, amend = false) => last(await run(repo, { op: 'commit', message: 'mio', amend, seen: view }));

    it('se nulla è cambiato il commit si fa', async () => {
      const repo = await fresh();
      repo.write('a.txt', 'a\n');
      repo.git('add', 'a.txt');
      const view = await seen(repo);
      repo.write('b.txt', 'fuori dallo stage\n');
      expect(await commit(repo, view)).toMatchObject({ ok: true });
      expect(repo.git('show', '--name-only', '--format=%s', 'HEAD').split('\n').filter(Boolean)).toEqual(['mio', 'a.txt']);
    });

    it('un file messo in stage da altri dopo l\'ultima lettura, o un contenuto diverso dello stesso file, dà "stale" e non registra nulla', async () => {
      for (const [file, text] of [['di-un-agente.txt', 'x\n'], ['a.txt', 'altro contenuto\n']] as const) {
        const repo = await fresh();
        repo.write('a.txt', 'a\n');
        repo.git('add', 'a.txt');
        const view = await seen(repo);
        repo.write(file, text);
        repo.git('add', file);
        const before = snapshot(repo);
        expect(await commit(repo, view), file).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('stage') });
        expect(snapshot(repo)).toEqual(before);
      }
    });

    it('un amend non corregge il commit che un altro ha fatto nel frattempo', async () => {
      const repo = await fresh();
      const view = await seen(repo);
      const other = repo.commit('di un agente');
      expect(await commit(repo, view, true)).toMatchObject({ ok: false, code: 'stale' });
      expect(repo.git('rev-parse', 'HEAD').trim()).toBe(other);
    });

    it('non finisce su un altro branch, anche se è fermo sullo stesso commit', async () => {
      const repo = await fresh();
      repo.write('a.txt', 'a\n');
      repo.git('add', 'a.txt');
      const view = await seen(repo);
      repo.git('switch', '-q', '-c', 'altro');
      expect(await commit(repo, view)).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('branch') });
    });

    it('la forma di "seen" si controlla', async () => {
      const repo = await fresh();
      for (const wrong of [1, {}, { head: 1, branch: null, pending: null, staged: null }, { head: null, branch: null, pending: 'boh', staged: null }, { head: null, branch: null, pending: null, staged: null, altro: 1 }]) {
        expect((await client.post('/api/run', { ws: 'w1', repo: await idOf(repo.path), operation: { op: 'commit', message: 'x', amend: false, seen: wrong } })).status).toBe(400);
      }
    });
  });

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


describe('commit, esiti veri', () => {
  it('con commit.cleanup=strip la riga che inizia con # resta nel messaggio', async () => {
    const repo = await fresh();
    repo.git('config', 'commit.cleanup', 'strip');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    expect(last(await run(repo, { op: 'commit', message: 'Titolo\n\n# resta\n', amend: false }))).toMatchObject({ ok: true });
    expect(repo.git('log', '-1', '--format=%B')).toContain('# resta');
  });

  it('con file in conflitto dà "invalid" e li nomina, anche durante un merge', async () => {
    const repo = await fresh();
    repo.commit('base', { 'conflitto.txt': 'base\n' });
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'conflitto.txt': 'altro\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'conflitto.txt': 'principale\n' });
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    const before = snapshot(repo);
    const end = last(await run(repo, { op: 'commit', message: 'x', amend: false }));
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toContain('conflitto.txt');
    expect(snapshot(repo)).toEqual(before);
  });

  it('un sottomodulo in stage conta come modifica in stage', async () => {
    const lib = await fresh();
    const repo = await fresh();
    repo.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib.path, 'lib');
    repo.git('commit', '-q', '-m', 'sottomodulo');
    lib.commit('avanti', { 'nuovo.txt': 'n\n' });
    repo.git('-C', 'lib', '-c', 'protocol.file.allow=always', 'pull', '-q', 'origin', 'main').toString();
    repo.git('add', 'lib');
    repo.git('config', 'diff.ignoreSubmodules', 'all');
    repo.git('config', 'submodule.lib.ignore', 'all');
    const end = last(await run(repo, { op: 'commit', message: 'aggiorna', amend: false }));
    expect(end).toMatchObject({ ok: true });
  });

  it('unstage di un file in conflitto dà "invalid" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.commit('base', { 'conflitto.txt': 'base\n' });
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'conflitto.txt': 'altro\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'conflitto.txt': 'principale\n' });
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    const before = snapshot(repo);
    const end = last(await run(repo, { op: 'unstage', paths: ['conflitto.txt'] }));
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toContain('conflitto.txt');
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un hook che stampa frasi di git non cambia la classificazione', async () => {
    for (const phrase of ['Authentication failed for user test', 'Author identity unknown', 'Unable to create \'/x/.git/index.lock\': File exists.', 'error: gpg failed to sign the data']) {
      const repo = await fresh();
      hook(repo, 'pre-commit', `echo "${phrase}" >&2; exit 1`);
      repo.write('a.txt', 'a\n');
      repo.git('add', 'a.txt');
      const before = snapshot(repo);
      const end = last(await run(repo, { op: 'commit', message: 'x', amend: false }));
      expect(end, phrase).toMatchObject({ ok: false, code: 'failed' });
      expect(snapshot(repo), phrase).toEqual(before);
    }
  });

  it.skipIf(IS_WINDOWS)('una firma SSH con la chiave mancante dà "auth" e non cambia nulla', async () => {
    const repo = await fresh();
    repo.git('config', 'gpg.format', 'ssh');
    repo.git('config', 'user.signingkey', join(base, 'non-esiste', 'chiave.pub'));
    repo.git('config', 'commit.gpgsign', 'true');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'commit', message: 'x', amend: false }))).toMatchObject({ ok: false, code: 'auth' });
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un index bloccato durante il commit dà "locked"', async () => {
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const lock = join(repo.path, '.git', 'index.lock');
    writeFileSync(lock, '');
    try {
      const before = snapshot(repo);
      expect(last(await run(repo, { op: 'commit', message: 'x', amend: false }))).toMatchObject({ ok: false, code: 'locked' });
      expect(snapshot(repo)).toEqual(before);
    } finally { rmSync(lock, { force: true }); }
  });

  it.skipIf(IS_WINDOWS).each([false, true])('cancel durante un hook finale: il commit esiste, quindi l\'esito è positivo (amend: %s)', async (amend) => {
    const repo = await fresh();
    hook(repo, 'post-commit', 'echo finale >&2; sleep 3');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    if (amend) { repo.git('-c', 'core.hooksPath=/nonexistent', 'commit', '-q', '-m', 'vecchio'); repo.write('b.txt', 'b\n'); repo.git('add', 'b.txt'); }
    const head = repo.git('rev-parse', 'HEAD').trim();
    let job = '';
    const lines = await run(repo, { op: 'commit', message: 'nuovo', amend }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    });
    const end = last(lines);
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toMatch(/hook finale/);
    expect(end.check).toBe(true); // riuscito, ma da leggere
    expect(repo.git('rev-parse', 'HEAD').trim()).not.toBe(head);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('nuovo');
  });
});


const STILL_STAGED = 'Nel frattempo il branch è cambiato e ci sono ancora modifiche in stage: controlla gli ultimi commit prima di riprovare.';

describe('commit, di chi è davvero', () => {
  const commitOf = (repo: TestRepo, message: string) =>
    repo.git('commit-tree', repo.git('rev-parse', 'HEAD^{tree}').trim(), '-p', 'HEAD', '-m', message).trim();

  it.skipIf(IS_WINDOWS)('un altro processo che sposta HEAD durante l\'hook non fa risultare nostro il suo commit', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'echo avviato >&2; sleep 2');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let moved = false;
    const lines = await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !moved) {
        moved = true;
        repo.git('update-ref', 'HEAD', commitOf(repo, 'altrui'));
      }
    });
    const end = last(lines);
    expect(end).toMatchObject({ ok: false, code: 'stale' });
    expect(end.message).toBe(STILL_STAGED);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('altrui');
    expect(staged(repo)).toEqual(['a.txt']);
  });

  it.skipIf(IS_WINDOWS)('un hook che fa un commit per conto suo e poi fallisce non dà un esito positivo', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', 'C=$(git commit-tree "$(git rev-parse \'HEAD^{tree}\')" -p HEAD -m dalhook) && git update-ref HEAD "$C"; exit 1');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }));
    expect(end).toMatchObject({ ok: false, code: 'stale' });
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('dalhook');
    expect(staged(repo)).toEqual(['a.txt']);
  });

  it.skipIf(IS_WINDOWS)('cancel durante un hook finale dopo la conclusione di un merge: il commit è nostro', async () => {
    const repo = await fresh();
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'o.txt': 'o\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'p.txt': 'p\n' });
    repo.git('merge', '--no-commit', '--no-ff', 'altro');
    hook(repo, 'post-commit', 'echo finale >&2; sleep 3');
    let job = '';
    const end = last(await run(repo, { op: 'commit', message: 'concludi', amend: false }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject({ ok: true });
    expect(repo.git('rev-list', '--parents', '-n1', 'HEAD').trim().split(' ')).toHaveLength(3);
  });

  it.skipIf(IS_WINDOWS)('una firma SSH senza user.signingkey dà "auth"', async () => {
    const repo = await fresh();
    repo.git('config', 'gpg.format', 'ssh');
    repo.git('config', 'commit.gpgsign', 'true');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'commit', message: 'x', amend: false }))).toMatchObject({ ok: false, code: 'auth' });
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un repository con un apostrofo nel percorso: l\'index bloccato dà "locked"', async () => {
    const dir = join(base, "l'apostrofo");
    mkdirSync(dir);
    extraPaths.push(dir);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    g('init', '-q', '--initial-branch', 'main');
    g('config', 'user.name', 'Prova');
    g('config', 'user.email', 'prova@example.com');
    g('config', 'commit.gpgsign', 'false');
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    g('add', 'a.txt');
    latest = dir;
    await publish();
    const lock = join(dir, '.git', 'index.lock');
    writeFileSync(lock, '');
    try {
      expect(last(await run(dir, { op: 'commit', message: 'x', amend: false }))).toMatchObject({ ok: false, code: 'locked' });
      expect(last(await run(dir, { op: 'stage', paths: ['a.txt'] }))).toMatchObject({ ok: false, code: 'locked' });
    } finally { rmSync(lock, { force: true }); }
  });

  it('togliere dallo stage migliaia di percorsi non dipende dal limite degli argomenti', async () => {
    const repo = await fresh();
    repo.write('vero.txt', 'v\n');
    repo.git('add', 'vero.txt');
    const paths = Array.from({ length: 2600 }, (_, i) => `cartella-con-un-nome-molto-lungo-${'x'.repeat(250)}/file-${i}.txt`);
    expect(last(await run(repo, { op: 'unstage', paths: [...paths, 'vero.txt'] }))).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual([]);
  });

  it('unstage di una cartella che contiene un file in conflitto dà "invalid"', async () => {
    const repo = await fresh();
    repo.commit('base', { 'dir/conflitto.txt': 'base\n' });
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'dir/conflitto.txt': 'altro\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'dir/conflitto.txt': 'principale\n' });
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    const before = snapshot(repo);
    for (const path of ['dir', 'dir/']) {
      expect(last(await run(repo, { op: 'unstage', paths: [path] }))).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(last(await run(repo, { op: 'unstage', paths: ['README.md'] }))).toMatchObject({ ok: true });
    expect(snapshot(repo)).toEqual(before);
  });
});


describe('commit, esito dedotto da ciò che è rimasto in stage', () => {
  // Lo stesso hook gira anche per il commit dell'altro processo: dorme solo la prima volta.
  const ONCE = 'if [ ! -e .git/gia ]; then : > .git/gia; echo avviato >&2; sleep 2; fi';
  const hookCommit = 'C=$(git commit-tree "$(git rev-parse \'HEAD^{tree}\')" -p HEAD -m sopra) && git update-ref HEAD "$C"';

  const prefix = 'printf \'PROJ-1 \' | cat - "$1" > "$1.nuovo" && mv "$1.nuovo" "$1"';
  const changeId = 'printf "\\nChange-Id: I0123\\n" >> "$1"';
  const cases = [
    ['commit-msg', false], ['commit-msg', true], ['prepare-commit-msg', false], ['prepare-commit-msg', true],
  ] as const;

  it.skipIf(IS_WINDOWS).each(cases)('un hook %s cambia il messaggio e il post-commit viene annullato: esito positivo che lo dice (amend %s)', async (name, amend) => {
    const body = name === 'commit-msg' ? changeId : prefix;
    const repo = await fresh();
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    if (amend) { repo.git('commit', '-q', '-m', 'vecchio'); repo.write('b.txt', 'b\n'); repo.git('add', 'b.txt'); }
    hook(repo, name, body);
    hook(repo, 'post-commit', 'echo finale >&2; sleep 3');
    let job = '';
    const end = last(await run(repo, { op: 'commit', message: 'originale', amend }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain(repo.git('rev-parse', '--short', 'HEAD').trim());
    expect(end.message).toMatch(/messaggio/);
    expect(repo.git('log', '-1', '--format=%B')).not.toBe('originale\n');
  });

  it.skipIf(IS_WINDOWS)('un commit arrivato sopra il nostro durante il post-commit non cambia l\'esito', async () => {
    const repo = await fresh();
    hook(repo, 'post-commit', `${hookCommit}; echo finale >&2; sleep 3`);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let job = '';
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain(repo.git('rev-parse', '--short', 'HEAD~1').trim());
    expect(end.message).not.toMatch(/messaggio/);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('sopra');
  });

  it.skipIf(IS_WINDOWS)('un altro processo che commette solo il proprio file lascia il nostro in stage: "stale"', async () => {
    const repo = await fresh();
    repo.commit('altro file', { 'altro.txt': 'uno\n' });
    hook(repo, 'pre-commit', ONCE);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    repo.write('altro.txt', 'due\n');
    let moved = false;
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !moved) {
        moved = true;
        repo.git('commit', '-q', '-m', 'altrui', '--only', 'altro.txt');
      }
    }));
    expect(end).toMatchObject({ ok: false, code: 'stale' });
    expect(end.message).toMatch(/in stage/);
    expect(staged(repo)).toEqual(['a.txt']);
  });

  it.skipIf(IS_WINDOWS)('un altro processo che commette anche il nostro file: esito positivo con il messaggio da controllare', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', ONCE);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let moved = false;
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !moved) {
        moved = true;
        repo.git('commit', '-q', '-m', 'altrui');
      }
    }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain(repo.git('rev-parse', '--short', 'HEAD').trim());
    expect(end.message).toMatch(/messaggio/);
    expect(staged(repo)).toEqual([]);
  });

  it.skipIf(IS_WINDOWS)('un altro processo che corregge con lo stesso messaggio e --only, con il nostro file ancora in stage: "stale"', async () => {
    const repo = await fresh();
    repo.commit('con altro', { 'altro.txt': 'uno\n' });
    hook(repo, 'pre-commit', ONCE);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    repo.write('altro.txt', 'due\n');
    let moved = false;
    const end = last(await run(repo, { op: 'commit', message: 'stesso', amend: true }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !moved) {
        moved = true;
        repo.git('commit', '-q', '--amend', '--only', '-m', 'stesso', 'altro.txt');
      }
    }));
    expect(end).toMatchObject({ ok: false, code: 'stale' });
    expect(staged(repo)).toEqual(['a.txt']);
  });

  it.skipIf(IS_WINDOWS)('senza un commit riconoscibile e con nulla in stage dà "stale" senza dire che non è stato committato nulla', async () => {
    const repo = await fresh();
    hook(repo, 'pre-commit', ONCE);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let moved = false;
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !moved) {
        moved = true;
        repo.git('update-ref', 'HEAD', repo.git('commit-tree', repo.git('write-tree').trim(), '-m', 'orfano').trim());
      }
    }));
    expect(end).toMatchObject({ ok: false, code: 'stale' });
    expect(end.message).toMatch(/ultimi commit/);
    expect(end.message).not.toMatch(/nulla di ciò/);
  });

  it.skipIf(IS_WINDOWS).each([
    ['ciò che è in stage', 'echo rotto > .git/index', { ok: false, code: 'stale' }, /^Il branch è cambiato nel frattempo: controlla gli ultimi commit/],
    ['il messaggio', 'git config log.date non-valida', { ok: true }, /non è stato possibile controllare il messaggio/],
  ] as const)('se il controllo non riesce non si afferma nulla su %s', async (_what, body, outcome, text) => {
    const repo = await fresh();
    hook(repo, 'post-commit', `${body}; echo finale >&2; sleep 3`);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let job = '';
    const end = last(await run(repo, { op: 'commit', message: 'nostro', amend: false }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject(outcome);
    expect(end.message).toMatch(text);
  });

  it.skipIf(IS_WINDOWS)('un messaggio con accenti e i18n.logOutputEncoding=ISO-8859-1 è riconosciuto come il nostro', async () => {
    const repo = await fresh();
    repo.git('config', 'i18n.logOutputEncoding', 'ISO-8859-1');
    hook(repo, 'post-commit', 'echo finale >&2; sleep 3');
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    let job = '';
    const end = last(await run(repo, { op: 'commit', message: 'caffè più', amend: false }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('finale')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject({ ok: true });
    expect(end.message).not.toMatch(/messaggio/);
  });
});

describe('percorsi normalizzati', () => {
  async function conflicted(): Promise<TestRepo> {
    const repo = await fresh();
    repo.commit('base', { 'dir/conflitto.txt': 'base\n' });
    repo.git('checkout', '-q', '-b', 'altro');
    repo.commit('altro', { 'dir/conflitto.txt': 'altro\n' });
    repo.git('checkout', '-q', 'main');
    repo.commit('principale', { 'dir/conflitto.txt': 'principale\n' });
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    return repo;
  }

  it.each(['.', './', './dir', 'dir/.', 'dir/./conflitto.txt', 'dir//conflitto.txt', './dir//', 'dir/'])('unstage di %j non perde il conflitto', async (path) => {
    const repo = await conflicted();
    const before = snapshot(repo);
    expect(last(await run(repo, { op: 'unstage', paths: [path] }))).toMatchObject({ ok: false, code: 'invalid' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('stage di un percorso scritto in modo non canonico agisce sul file giusto', async () => {
    const repo = await fresh();
    repo.write('sub/uno.txt', '1\n');
    repo.write('sub/due.txt', '2\n');
    expect(last(await run(repo, { op: 'stage', paths: ['./sub//uno.txt'] }))).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual(['sub/uno.txt']);
    expect(last(await run(repo, { op: 'stage', paths: ['.'] }))).toMatchObject({ ok: true });
    expect(staged(repo)).toEqual(['sub/due.txt', 'sub/uno.txt']);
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

  it('se l\'hook interrotto non rimette le modifiche che aveva messo da parte lo si dice, con i nomi e dove cercarle', async () => {
    const times = { ...stopTimes };
    let job = '';
    Object.assign(stopTimes, { ask: 500, insist: 200 });
    try {
      for (const restores of [true, false]) {
        const repo = await fresh();
        repo.commit('base', { 'a.txt': 'a\n', 'perché.txt': 'b\n' });
        repo.write('a.txt', 'in stage\n');
        repo.git('add', 'a.txt');
        repo.write('a.txt', 'in stage, e altro\n');
        repo.write('perché.txt', 'ore di lavoro\n');
        hook(repo, 'pre-commit', `${restores ? 'trap "git reset -q --hard; git stash pop -q --index; exit 1" INT' : 'trap "" INT TERM'}\ngit stash push -q --keep-index\necho avviato >&2\n${waitFor(join(repo.path, '.git', 'mai'))}`);
        const lines = await run(repo, { op: 'commit', message: 'x', amend: false }, (line) => { if (line.type === 'start') job = line.job; if (line.type === 'output' && line.text.includes('avviato')) void client.post('/api/cancel', { job }); });
        const end = last(lines);
        expect([end.ok, end.code, end.files]).toEqual([false, 'cancelled', restores ? undefined : ['a.txt', 'perché.txt']]);
        if (restores) expect([end.message, readFileSync(join(repo.path, 'perché.txt'), 'utf8')]).toEqual(['Operazione annullata', 'ore di lavoro\n']);
        else expect(end.message).toMatch(/non sono più nella cartella.*git stash list/);
      }
    } finally { Object.assign(stopTimes, times); }
  }, 20_000);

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
    hook(repo, 'pre-commit', `echo inizio >> "${log}"; sleep 1; echo fine >> "${log}"`);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    writeFileSync(join(other, 'b.txt'), 'b\n');
    repo.git('-C', other, 'add', 'b.txt');
    const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
    const first = run(repo, { op: 'commit', message: 'principale', amend: false });
    await until(() => lines().length === 1);
    const second = run(other, { op: 'commit', message: 'worktree', amend: false });
    await until(() => server.jobs() === 2);
    await new Promise((r) => setTimeout(r, 400)); // il primo hook dorme ancora: il secondo non può essere partito
    expect(lines()).toEqual(['inizio']);
    expect(last(await first)).toMatchObject({ ok: true });
    expect(last(await second)).toMatchObject({ ok: true });
    expect(lines()).toEqual(['inizio', 'fine', 'inizio', 'fine']);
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

  it('dopo un\'operazione arriva "changed" per il repository e per il suo worktree, anche se nulla è cambiato su disco', async () => {
    const repo = await fresh();
    const other = join(base, `wt-${Math.random().toString(36).slice(2)}`);
    extraPaths.push(other);
    repo.git('worktree', 'add', '-q', '-b', 'evento', other);
    await publish();
    const wanted = new Set([await idOf(repo.path), await idOf(other)]);
    await new Promise((r) => setTimeout(r, 400)); // gli avvisi dei cambiamenti di prima
    const seen = new Set<string>();
    const listening = client.lines('/api/events', undefined, (line) => { if (line.type === 'changed') seen.add(line.repo); return [...wanted].every((id) => seen.has(id)); });
    await until(() => server.windows() >= 1);
    // Un fetch senza remoti non tocca il disco: l'osservatore non può essere la fonte dell'evento.
    expect(last(await run(repo, { op: 'fetch' }))).toMatchObject({ ok: false, code: 'noRemote' });
    await listening;
    expect(seen).toEqual(wanted);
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

  it('una richiesta già in arrivo durante close() non parte dopo la chiusura', async () => {
    const own = await startServer({ port: 0, webDir: join(base, 'web') });
    const mine = await api(own);
    const repo = await fresh();
    // Una radice grande rende lenta la scoperta: la richiesta resta in volo mentre si chiude.
    const wide = join(base, 'larga');
    for (let i = 0; i < 300; i++) for (let j = 0; j < 4; j++) mkdirSync(join(wide, `d${i}`, `s${j}`), { recursive: true });
    const slow: Workspace = {
      id: 'lento', name: 'lento', roots: [wide], excluded: [], extra: [repo.path], order: [], favorites: [],
      ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null,
    };
    const all = [...(await client.get('/api/workspaces')).body, slow];
    expect((await mine.put('/api/workspaces', all)).status).toBe(200);
    repo.write('a.txt', 'a\n');
    repo.git('add', 'a.txt');
    const head = repo.git('rev-parse', 'HEAD').trim();
    const id = await idOf(repo.path);
    const request = mine.post('/api/run', { ws: 'lento', repo: id, operation: { op: 'commit', message: 'tardivo', amend: false } }).catch(() => null);
    await new Promise((r) => setTimeout(r, 15));
    await own.close();
    const afterClose = repo.git('rev-parse', 'HEAD').trim();
    await request;
    await new Promise((r) => setTimeout(r, 600));
    expect(own.jobs()).toBe(0);
    expect(repo.git('rev-parse', 'HEAD').trim()).toBe(afterClose);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe(afterClose === head ? 'iniziale' : 'tardivo');
  });
});
