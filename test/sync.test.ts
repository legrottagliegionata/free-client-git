import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobLine, Replaced, Workspace } from '../shared/api';
import { startServer } from '../server/http/server';
import { readReplaced } from '../server/git/replaced';
import { repoId } from '../server/workspace/discover';
import { saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, waitFor, type TestRepo } from './fixtures';

const IS_WINDOWS = process.platform === 'win32';

let base: string;
let server: Awaited<ReturnType<typeof startServer>>;
let client: Api;
const integration: Record<string, string> = {};

beforeAll(async () => {
  await makeRepo(); // prepara l'ambiente isolato
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-sync-')));
  const web = join(base, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  server = await startServer({ port: 0, webDir: web });
  client = await api(server);
});

afterAll(async () => {
  await server.close();
  rmSync(base, { recursive: true, force: true });
  cleanupFixtures();
});

/** Il workspace contiene solo il repository della prova in corso: la scoperta resta veloce. */
async function publish(repo: TestRepo): Promise<void> {
  const ws: Workspace = {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: [repo.path], order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration, done: {}, autoFetchMinutes: null,
  };
  await saveWorkspaces([ws]);
  expect((await client.put('/api/workspaces', [ws])).status).toBe(200);
}

async function fresh(opts: { remote?: boolean; branch?: string; empty?: boolean } = { remote: true }): Promise<TestRepo> {
  const repo = await makeRepo(opts);
  await publish(repo);
  return repo;
}

/** Repository con develop sul remoto e un branch di lavoro che parte da lì. */
async function withDevelop(): Promise<TestRepo> {
  return fresh({ remote: true, branch: 'develop' });
}

async function run(repo: TestRepo | string, operation: unknown, onLine?: (line: any) => boolean | void): Promise<JobLine[]> {
  const path = typeof repo === 'string' ? repo : repo.path;
  return client.lines('/api/run', { ws: 'w1', repo: await repoId(path), operation }, onLine);
}

type End = Extract<JobLine, { type: 'end' }>;
const last = (lines: JobLine[]) => lines.at(-1) as End;
const result = async (repo: TestRepo | string, operation: unknown) => last(await run(repo, operation));

const bare = (dir: string, ...args: string[]) => execFileSync('git', ['--git-dir', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const refsOf = (dir: string): Record<string, string> =>
  Object.fromEntries(bare(dir, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));
const sha = (repo: TestRepo, ref = 'HEAD') => repo.git('rev-parse', ref).trim();
const short = (repo: TestRepo, ref = 'HEAD') => repo.git('rev-parse', '--short', ref).trim();
const upstreamOf = (repo: TestRepo, branch: string) => repo.git('for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`).trim();
const current = (repo: TestRepo) => repo.git('symbolic-ref', 'HEAD').trim();

function script(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}
const hook = (repo: TestRepo, name: string, body: string) => script(join(repo.path, '.git', 'hooks', name), body);
const serverHook = (repo: TestRepo, name: string, body: string) => script(join(repo.remote!, 'hooks', name), body);

function addRemote(repo: TestRepo, name: string): string {
  const dir = join(dirname(repo.path), `${name.replace(/\W/g, '-')}.git`);
  execFileSync('git', ['init', '-q', '--bare', dir]);
  repo.git('remote', 'add', name, dir);
  return dir;
}

let clones = 0;
/** Un collega: un altro clone dello stesso remoto, che vi invia un commit. */
function colleague(repo: TestRepo, branch: string, files: Record<string, string> = { [`collega-${clones}.txt`]: 'x\n' }): string {
  const dir = join(base, `collega-${++clones}`);
  execFileSync('git', ['clone', '-q', '--branch', branch, repo.remote!, dir], { stdio: 'ignore' });
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Collega', '-c', 'user.email=c@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  g('add', '-A');
  g('commit', '-q', '-m', 'del collega');
  g('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  return g('rev-parse', 'HEAD').trim();
}

function walk(dir: string, prefix: string, found: Record<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(join(dir, entry.name), rel, found);
    else found[rel] = readFileSync(join(dir, entry.name), 'latin1');
  }
}

/** HEAD, branch locali, index e cartella di lavoro. */
function snapshot(repo: TestRepo) {
  const files: Record<string, string> = {};
  walk(repo.path, '', files);
  return { head: readFileSync(join(repo.path, '.git', 'HEAD'), 'utf8'), heads: repo.git('for-each-ref', 'refs/heads'), index: repo.git('ls-files', '-s', '-z'), files };
}

const push = (repo: TestRepo, branch: string, at = sha(repo, `refs/heads/${branch}`)) => result(repo, { op: 'push', ref: `refs/heads/${branch}`, sha: at });
const forcePush = (repo: TestRepo, branch: string, remoteSha: string, at = sha(repo, `refs/heads/${branch}`)) =>
  result(repo, { op: 'forcePush', ref: `refs/heads/${branch}`, sha: at, remoteSha });

describe('fetch', () => {
  it('fetch elimina i riferimenti remoti spariti', async () => {
    const repo = await fresh();
    repo.git('push', '-q', 'origin', 'main:effimero');
    bare(repo.remote!, 'update-ref', '-d', 'refs/heads/effimero');
    const arrived = colleague(repo, 'main');
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: true });
    const remaining = repo.git('for-each-ref', '--format=%(refname)', 'refs/remotes').trim().split('\n');
    expect(remaining.filter((r) => r !== 'refs/remotes/origin/HEAD')).toEqual(['refs/remotes/origin/main']); // git recente crea anche origin/HEAD
    expect(sha(repo, 'refs/remotes/origin/main')).toBe(arrived);
  });

  it('un remoto che non risponde non nasconde gli altri, e si dice quale', async () => {
    const repo = await fresh();
    repo.git('remote', 'add', 'assente', join(base, 'non-esiste.git'));
    const other = addRemote(repo, 'zeta');
    repo.git('push', '-q', other, 'main:altro');
    const arrived = colleague(repo, 'main');
    const end = await result(repo, { op: 'fetch' });
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toMatch(/non riuscito da assente/);
    expect(end.message).toMatch(/riuscito da origin, zeta/);
    expect(sha(repo, 'refs/remotes/origin/main')).toBe(arrived);
    expect(sha(repo, 'refs/remotes/zeta/altro')).toBe(sha(repo, 'main'));
  });

  it('senza remoti dà "noRemote"', async () => {
    const repo = await fresh({});
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: false, code: 'noRemote' });
  });

  it('non elimina tag e branch locali, qualunque sia la configurazione del remoto', async () => {
    const repo = await fresh();
    repo.git('config', 'fetch.pruneTags', 'true');
    repo.git('tag', 'solo-mio');
    repo.git('branch', 'solo-mio');
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: true });
    repo.git('config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*');
    repo.git('config', '--add', 'remote.origin.fetch', 'refs/heads/*:refs/heads/*');
    repo.git('checkout', '-q', '--detach'); // git non aggiorna il branch corrente
    await result(repo, { op: 'fetch' });
    expect(sha(repo, 'refs/tags/solo-mio')).toBe(sha(repo));
    expect(sha(repo, 'refs/heads/solo-mio')).toBe(sha(repo));
  });

  it.skipIf(IS_WINDOWS)('non scende nei submodule, qualunque sia la configurazione', async () => {
    const lib = await makeRepo({ remote: true });
    const repo = await fresh();
    repo.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.remote!, 'lib');
    repo.commit('con submodule');
    repo.git('push', '-q');
    const note = join(base, 'submodule-contattato');
    repo.git('-C', 'lib', 'config', 'remote.origin.uploadpack', join(base, 'upload-submodule'));
    script(join(base, 'upload-submodule'), `echo x >> '${note}'\nexec git-upload-pack "$@"`);
    // Un collega porta avanti il submodule: è il caso in cui git, da sé, lo scaricherebbe.
    const tip = lib.commit('avanti');
    lib.git('push', '-q');
    const tree = repo.git('ls-tree', 'HEAD').replace(/(160000 commit )[0-9a-f]+/, `$1${tip}`);
    const made = execFileSync('git', ['mktree', '--missing'], { cwd: repo.path, input: tree, encoding: 'utf8' }).trim();
    const theirs = repo.git('commit-tree', made, '-p', 'HEAD', '-m', 'loro').trim();
    for (const value of [null, 'on-demand', 'true']) {
      if (value) for (const key of ['fetch.recurseSubmodules', 'submodule.recurse']) if (key[0] === 'f' || value === 'true') repo.git('config', key, value);
      repo.git('--git-dir', repo.remote!, 'fetch', '-q', repo.path, `+${theirs}:refs/heads/main`);
      repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      expect(await result(repo, { op: 'fetch' }), String(value)).toMatchObject({ ok: true });
      expect(sha(repo, 'origin/main')).toBe(theirs);
      expect(existsSync(note), String(value)).toBe(false);
    }
  });

  it('una regola di fetch che scrive nei branch locali viene ignorata, e si dice', async () => {
    const repo = await fresh();
    colleague(repo, 'main');
    repo.git('config', '--unset-all', 'remote.origin.fetch');
    repo.git('config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
    const mine = repo.commit('mai inviato');
    repo.git('branch', 'solo-mio');
    repo.git('switch', '-q', '--detach');
    repo.git('push', '-q', repo.remote!, 'HEAD~1:refs/heads/effimero');
    const local = () => repo.git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags');
    const before = local();
    const lines = await run(repo, { op: 'fetch' });
    expect(last(lines)).toMatchObject({ ok: true });
    expect(lines.map((l) => (l.type === 'output' ? l.text : '')).join('')).toContain('GitWorkspaces non applica queste regole di fetch di origin: +refs/heads/*:refs/heads/*\n');
    expect(local()).toBe(before);
    expect(sha(repo, 'main')).toBe(mine);
    const remotes = refsOf(repo.remote!);
    expect(sha(repo, 'refs/remotes/origin/main')).toBe(remotes['refs/heads/main']);
    expect(sha(repo, 'refs/remotes/origin/effimero')).toBe(remotes['refs/heads/effimero']);
    bare(repo.remote!, 'update-ref', '-d', 'refs/heads/effimero');
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: true });
    expect(repo.git('for-each-ref', 'refs/remotes/origin/effimero')).toBe('');
    expect(local()).toBe(before);
  });

  it('per una regola ignorata che non riguarda i branch non si parla di branch locali', async () => {
    const repo = await fresh();
    repo.git('config', '--add', 'remote.origin.fetch', '+refs/notes/*:refs/notes/*');
    const lines = await run(repo, { op: 'fetch' });
    expect(last(lines)).toMatchObject({ ok: true });
    const output = lines.map((l) => (l.type === 'output' ? l.text : '')).join('');
    expect(output).toContain('+refs/notes/*:refs/notes/*');
    expect(output).not.toMatch(/branch locali|scriv/);
  });

  it('le destinazioni scritte in forma breve valgono come le intende git', async () => {
    const repo = await fresh();
    const specs = ['+refs/heads/main:remotes/origin/abbrev', '+refs/heads/main:tags/punta', '+refs/heads/main:heads/copia', '+refs/heads/main:copia-2'];
    for (const spec of specs) repo.git('config', '--add', 'remote.origin.fetch', spec);
    repo.git('tag', 'solo-mio');
    const tip = sha(repo);
    let output = '';
    for (let i = 0; i < 2; i++) {
      const lines = await run(repo, { op: 'fetch' });
      expect(last(lines)).toMatchObject({ ok: true });
      output += lines.map((l) => (l.type === 'output' ? l.text : '')).join('');
    }
    expect(sha(repo, 'refs/remotes/origin/abbrev')).toBe(tip);
    expect(sha(repo, 'refs/tags/punta')).toBe(tip);
    expect(sha(repo, 'refs/tags/solo-mio')).toBe(tip);
    expect(repo.git('for-each-ref', '--format=%(refname)', 'refs/heads').trim()).toBe('refs/heads/main');
    expect(output).not.toMatch(/\[deleted\]/);
    const ignored = output.split('\n').find((l) => l.includes('non applica'))!;
    expect(ignored).toContain(specs[2]);
    expect(ignored).toContain(specs[3]);
    expect(ignored).not.toContain('abbrev');
    expect(ignored).not.toContain('punta');
  });

  /** Un tag v1 diverso da quello del remoto, e sul remoto un tag nuovo che nessun branch raggiunge. */
  function withTags(repo: TestRepo): { mine: string; theirs: string } {
    const mine = sha(repo);
    const theirs = repo.git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'loro').trim();
    repo.git('push', '-q', 'origin', `${theirs}:refs/tags/v1`, `${theirs}:refs/tags/nuovo`, `${theirs}:refs/tags/notte`);
    repo.git('tag', 'v1');
    return { mine, theirs };
  }
  const output = (lines: JobLine[]) => lines.map((l) => (l.type === 'output' ? l.text : '')).join('');
  const refNames = (repo: TestRepo, prefix: string) => repo.git('for-each-ref', '--format=%(refname)', prefix).split('\n').filter(Boolean);

  it.each([
    '+refs/tags/*:tags/*', 'refs/tags/*:tags/*', '+refs/heads/*:remotes/altro/*', '+refs/heads/*:heads/*', '+refs/heads/*:copie/*',
  ])('la regola %s, che git non applica, non cambia nulla e non ferma il fetch', async (spec) => {
    const repo = await fresh();
    const { mine } = withTags(repo);
    // Senza configurare il remoto "altro": il suo fetch rimetterebbe a posto ciò che quello di origin ha tolto.
    for (const name of ['main', 'suo']) repo.git('update-ref', `refs/remotes/altro/${name}`, 'HEAD');
    const arrived = colleague(repo, 'main');
    repo.git('config', '--add', 'remote.origin.fetch', spec);
    const lines = await run(repo, { op: 'fetch' });
    expect(last(lines)).toMatchObject({ ok: true });
    expect(output(lines)).toContain(`GitWorkspaces non applica queste regole di fetch di origin: ${spec}\n`);
    expect(sha(repo, 'refs/tags/v1')).toBe(mine);
    expect(refNames(repo, 'refs/heads')).toEqual(['refs/heads/main']);
    expect(refNames(repo, 'refs/remotes/altro')).toEqual(['refs/remotes/altro/main', 'refs/remotes/altro/suo']);
    expect(sha(repo, 'refs/remotes/altro/main')).toBe(mine);
    expect(sha(repo, 'refs/remotes/origin/main')).toBe(arrived);
  });

  it.each([
    ['+refs/tags/*:refs/tags/*', ['nuovo', 'v1']],
    ['refs/tags/*:refs/tags/*', ['nuovo', 'v1']],
    ['+refs/tags/v*:refs/tags/v*', ['v1']],
    ['+refs/tags/v1:refs/tags/v1', ['v1']],
    ['+refs/tags/v1:tags/v1', ['v1']],
    ['+refs/heads/v*:refs/tags/v*', ['v1', 'v2']],
  ])('con la regola %s nessun tag locale si sposta e il fetch riesce', async (spec, tags) => {
    const repo = await fresh();
    const { mine, theirs } = withTags(repo);
    repo.git('push', '-q', 'origin', `${theirs}:refs/heads/v1`, `${theirs}:refs/heads/v2`);
    const arrived = colleague(repo, 'main');
    repo.git('config', '--add', 'remote.origin.fetch', spec);
    repo.git('config', '--add', 'remote.origin.fetch', '^refs/tags/notte');
    repo.git('config', 'remote.origin.tagOpt', '--no-tags'); // solo ciò che chiede la regola
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: true });
    expect(repo.git('tag').trim().split('\n')).toEqual(tags);
    expect(sha(repo, 'refs/tags/v1')).toBe(mine);
    expect(sha(repo, 'refs/remotes/origin/main')).toBe(arrived);
  });

  it('una regola di fetch per i tag non elimina quelli solo locali, ma i branch spariti si tolgono', async () => {
    const repo = await fresh();
    repo.git('config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*');
    repo.git('push', '-q', 'origin', 'main:effimero', 'main:refs/tags/loro');
    bare(repo.remote!, 'update-ref', '-d', 'refs/heads/effimero');
    repo.git('tag', 'solo-mio');
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: true });
    expect(repo.git('tag').trim().split('\n')).toEqual(['loro', 'solo-mio']);
    expect(repo.git('for-each-ref', 'refs/remotes/origin/effimero')).toBe('');
  });

  it.skipIf(IS_WINDOWS)('un accesso rifiutato dà "auth"', async () => {
    const repo = await fresh();
    const ssh = join(base, 'ssh-rifiutato');
    script(ssh, 'echo "git@esempio: Permission denied (publickey)." >&2; exit 255');
    repo.git('config', 'core.sshCommand', ssh);
    repo.git('remote', 'set-url', 'origin', 'ssh://git@esempio.invalid/x.git');
    expect(await result(repo, { op: 'fetch' })).toMatchObject({ ok: false, code: 'auth' });
    expect(await push(repo, 'main')).toMatchObject({ ok: false, code: 'auth' });
  });
});

describe('pull', () => {
  it('pull avanza in fast-forward', async () => {
    const repo = await fresh();
    const arrived = colleague(repo, 'main', { 'nuovo.txt': 'n\n' });
    const end = await result(repo, { op: 'pull' });
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain(short(repo));
    expect(sha(repo)).toBe(arrived);
    expect(readFileSync(join(repo.path, 'nuovo.txt'), 'utf8')).toBe('n\n');
    const again = await result(repo, { op: 'pull' });
    expect(again).toMatchObject({ ok: true });
    expect(again.message).toMatch(/già aggiornato/);
  });

  it('pull su branch divergente dà "diverged" e non cambia nulla', async () => {
    const repo = await fresh();
    colleague(repo, 'main');
    repo.commit('mio');
    for (const [key, value] of [['pull.rebase', 'true'], ['pull.ff', 'false'], ['branch.main.rebase', 'true'], ['merge.ff', 'false']] as const) repo.git('config', key, value);
    const before = snapshot(repo);
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'diverged' });
    expect(snapshot(repo)).toEqual(before);
  });

  it('con commit solo locali dice che è già aggiornato', async () => {
    const repo = await fresh();
    const mine = repo.commit('mio');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: true, message: expect.stringMatching(/già aggiornato/) });
    expect(sha(repo)).toBe(mine);
  });

  it('la configurazione non cambia il fast-forward', async () => {
    const repo = await fresh();
    for (const [key, value] of [['pull.rebase', 'true'], ['merge.ff', 'false'], ['merge.autoStash', 'true'], ['branch.main.mergeOptions', '--squash']] as const) repo.git('config', key, value);
    const arrived = colleague(repo, 'main');
    repo.write('README.md', 'in corso\n');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: true });
    expect(sha(repo)).toBe(arrived);
    expect(repo.git('status', '--porcelain').trim()).toBe('M README.md');
    expect(repo.git('stash', 'list')).toBe('');
  });

  it('con modifiche che verrebbero sovrascritte dà "dirty", elenca i file e non cambia nulla', async () => {
    const repo = await fresh();
    colleague(repo, 'main', { 'README.md': 'suo\n', 'perché no.txt': 'suo\n' });
    repo.write('README.md', 'mio\n');
    repo.write('perché no.txt', 'mio\n');
    repo.git('config', 'merge.autoStash', 'true');
    const before = snapshot(repo);
    const end = await result(repo, { op: 'pull' });
    expect(end).toMatchObject({ ok: false, code: 'dirty' });
    expect(end.message).toContain('README.md');
    expect(end.message).toContain('perché no.txt');
    expect(snapshot(repo)).toEqual(before);
  });

  it.each([
    ['branch.main.mergeOptions', '-s ours'], ['branch.main.mergeOptions', '--no-ff'], ['pull.twohead', 'ours'],
  ])('con %s = %s il pull resta un avanzamento diretto', async (key, value) => {
    const repo = await fresh();
    repo.git('config', key, value);
    const arrived = colleague(repo, 'main', { 'README.md': 'del collega\n' });
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: true });
    expect(sha(repo)).toBe(arrived);
    expect(readFileSync(join(repo.path, 'README.md'), 'utf8')).toBe('del collega\n');
  });

  it('le opzioni di merge non contano neppure se il nome del branch contiene "="', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'a=b');
    repo.git('push', '-q', '-u', 'origin', 'a=b');
    repo.git('config', 'branch.a=b.mergeOptions', '-s ours');
    const arrived = colleague(repo, 'a=b');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: true });
    expect(sha(repo)).toBe(arrived);
  });

  it('un file ignorato che il pull sovrascriverebbe dà "dirty" e resta com\'è', async () => {
    const repo = await fresh();
    colleague(repo, 'main', { '.env': 'pubblico\n' });
    writeFileSync(join(repo.path, '.git', 'info', 'exclude'), '.env\n');
    repo.write('.env', 'SEGRETO\n');
    const before = snapshot(repo);
    const end = await result(repo, { op: 'pull' });
    expect(end).toMatchObject({ ok: false, code: 'dirty' });
    expect(end.message).toContain('.env');
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un hook che ferma l\'avanzamento dopo l\'aggiornamento dei file non fa dire "dirty"', async () => {
    const repo = await fresh();
    colleague(repo, 'main', { 'README.md': 'suo\n' });
    hook(repo, 'reference-transaction', `if [ "$1" = prepared ] && grep -q refs/heads/main; then printf 'error: Your local changes to the following files would be overwritten by merge:\\n\\tfinto.txt\\n' >&2; exit 1; fi`);
    const before = sha(repo);
    const end = await result(repo, { op: 'pull' });
    expect(sha(repo)).toBe(before);
    expect(readFileSync(join(repo.path, 'README.md'), 'utf8')).toBe('suo\n'); // i file sono già cambiati
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).not.toContain('finto.txt');
    expect(end.message).toMatch(/alcuni file potrebbero/);
  });

  it('pull e push con HEAD staccato danno "invalid"', async () => {
    const repo = await fresh();
    repo.git('checkout', '-q', '--detach');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'invalid' });
    const end = await result(repo, { op: 'push', ref: 'HEAD', sha: sha(repo) });
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toMatch(/staccato/);
  });

  it('pull e push senza remoto danno "noRemote"', async () => {
    const repo = await fresh({});
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'noRemote' });
    expect(await push(repo, 'main')).toMatchObject({ ok: false, code: 'noRemote' });
  });

  it('con un\'operazione in sospeso, o senza un branch remoto seguito, dà "invalid"', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'solo');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'invalid' });
    repo.git('branch', '-q', '--set-upstream-to=main');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'invalid' });
    repo.commit('a');
    repo.git('switch', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'solo');
    const end = await result(repo, { op: 'pull' });
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toMatch(/merge/);
  });

  it('un branch eliminato sul remoto non risulta aggiornato', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'via');
    repo.git('push', '-q', '-u', 'origin', 'via');
    bare(repo.remote!, 'update-ref', '-d', 'refs/heads/via');
    const end = await result(repo, { op: 'pull' });
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toMatch(/non esiste più/);
  });

  it.skipIf(IS_WINDOWS)('un cambio di branch durante lo scaricamento ferma il pull', async () => {
    const repo = await fresh();
    colleague(repo, 'main');
    repo.git('branch', 'altro');
    const upload = join(base, 'upload-con-cambio');
    script(upload, `git -C '${repo.path}' symbolic-ref HEAD refs/heads/altro\nexec git-upload-pack "$@"`);
    repo.git('config', 'remote.origin.uploadpack', upload);
    const other = sha(repo, 'altro');
    expect(await result(repo, { op: 'pull' })).toMatchObject({ ok: false, code: 'stale' });
    expect(sha(repo, 'altro')).toBe(other);
    expect(sha(repo, 'main')).toBe(other);
  });
});

describe('push', () => {
  it('il primo push imposta il branch seguito', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'feature/S3-1-a');
    const mine = repo.commit('a');
    const before = refsOf(repo.remote!);
    const end = await push(repo, 'feature/S3-1-a');
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain('origin/feature/S3-1-a');
    expect(end.message).toContain(short(repo));
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/feature/S3-1-a': mine });
    expect(upstreamOf(repo, 'feature/S3-1-a')).toBe('refs/remotes/origin/feature/S3-1-a');
    const again = await push(repo, 'feature/S3-1-a');
    expect(again).toMatchObject({ ok: true });
    expect(again.message).toMatch(/già aggiornato/);
  });

  it('push invia il branch indicato, non quello corrente', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'uno');
    const one = repo.commit('uno');
    repo.git('switch', '-q', '-c', 'due');
    repo.commit('due');
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'uno')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/uno': one });
  });

  it('push e forcePush vanno al branch seguito anche se ha un nome diverso', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'lavoro');
    repo.commit('uno');
    repo.git('push', '-q', 'origin', 'lavoro:feature/S3-9-x');
    repo.git('branch', '-q', '--set-upstream-to=origin/feature/S3-9-x');
    const before = refsOf(repo.remote!);
    const two = repo.commit('due');
    expect((await push(repo, 'lavoro')).message).toContain('origin/feature/S3-9-x');
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/feature/S3-9-x': two });
    repo.git('commit', '-q', '--amend', '-m', 'due corretto');
    expect(await forcePush(repo, 'lavoro', two)).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/feature/S3-9-x': sha(repo) });
    expect(upstreamOf(repo, 'lavoro')).toBe('refs/remotes/origin/feature/S3-9-x');
  });

  it('push di un branch che segue develop con un altro nome crea origin/<nome del branch> e lo segue; develop sul remoto resta invariato', async () => {
    const repo = await withDevelop();
    repo.git('switch', '-q', '-c', 'feature/S3-2-b', '--track', 'origin/develop');
    const mine = repo.commit('b');
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'feature/S3-2-b')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/feature/S3-2-b': mine });
    expect(upstreamOf(repo, 'feature/S3-2-b')).toBe('refs/remotes/origin/feature/S3-2-b');
  });

  it('un branch protetto riconosciuto dal nome sul remoto non riceve il push anche se il riferimento locale si chiama in altro modo', async () => {
    const repo = await withDevelop();
    repo.git('config', 'remote.origin.fetch', '+refs/heads/develop:refs/remotes/origin/principale');
    repo.git('fetch', '-q', 'origin');
    repo.git('switch', '-q', '-c', 'lavoro');
    repo.git('config', 'branch.lavoro.remote', 'origin');
    repo.git('config', 'branch.lavoro.merge', 'refs/heads/develop');
    const before = refsOf(repo.remote!);
    const mine = repo.commit('x');
    expect(await forcePush(repo, 'lavoro', before['refs/heads/develop']!)).toMatchObject({ ok: false, code: 'protected' });
    expect(await push(repo, 'lavoro')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/lavoro': mine });
  });

  it('la configurazione di git non cambia né la destinazione né ciò che si invia', async () => {
    const repo = await fresh();
    const fork = addRemote(repo, 'fork');
    repo.git('switch', '-q', '-c', 'lavoro');
    repo.git('push', '-q', '-u', 'origin', 'lavoro');
    const mine = repo.commit('lavoro');
    repo.git('tag', '-a', 'v1', '-m', 'v1');
    repo.git('branch', 'altro');
    for (const [key, value] of [
      ['push.default', 'matching'], ['remote.pushDefault', 'fork'], ['branch.lavoro.pushRemote', 'fork'],
      ['remote.origin.push', '+refs/heads/*:refs/heads/*'], ['push.followTags', 'true'], ['push.autoSetupRemote', 'true'],
    ] as const) repo.git('config', key, value);
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'lavoro')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/lavoro': mine });
    expect(refsOf(fork)).toEqual({});
  });

  it('un submodule con commit non inviati non viene inviato insieme, qualunque sia push.recurseSubmodules', async () => {
    const repo = await fresh();
    const lib = await makeRepo({ remote: true });
    repo.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.remote!, 'lib');
    const inside = (...args: string[]) => repo.git('-C', 'lib', '-c', 'user.name=Prova', '-c', 'user.email=p@example.com', ...args);
    inside('commit', '-q', '--allow-empty', '-m', 'solo qui');
    const mine = repo.commit('con submodule');
    const before = refsOf(lib.remote!);
    for (const value of ['on-demand', 'only']) {
      repo.git('config', 'push.recurseSubmodules', value);
      expect(await push(repo, 'main'), value).toMatchObject({ ok: false, code: 'failed' });
    }
    expect(refsOf(lib.remote!)).toEqual(before);
    expect(refsOf(repo.remote!)['refs/heads/main']).not.toBe(mine);
    repo.git('config', '--unset', 'push.recurseSubmodules');
    expect(await push(repo, 'main')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(mine);
    expect(refsOf(lib.remote!)).toEqual(before);
  });

  it('senza branch seguito usa l\'unico remoto; con più remoti e nessun origin dà "invalid"', async () => {
    const repo = await fresh({});
    const only = addRemote(repo, 'azienda');
    expect(await push(repo, 'main')).toMatchObject({ ok: true });
    expect(refsOf(only)).toEqual({ 'refs/heads/main': sha(repo) });
    const second = addRemote(repo, 'altro');
    repo.git('branch', 'nuovo');
    expect(await push(repo, 'nuovo')).toMatchObject({ ok: false, code: 'invalid' });
    expect(refsOf(only)).toEqual({ 'refs/heads/main': sha(repo) });
    expect(refsOf(second)).toEqual({});
  });

  it('un remoto con una barra nel nome riceve il push nel branch giusto', async () => {
    const repo = await fresh({});
    const dir = addRemote(repo, 'gruppo/fork');
    repo.git('push', '-q', '-u', 'gruppo/fork', 'main:feature/z');
    const mine = repo.commit('z');
    expect(await push(repo, 'main')).toMatchObject({ ok: true });
    expect(refsOf(dir)).toEqual({ 'refs/heads/feature/z': mine });
  });

  it('push dà "stale" se il branch non è più a sha', async () => {
    const repo = await fresh();
    const seen = sha(repo);
    repo.commit('arrivato dopo');
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'main', seen)).toMatchObject({ ok: false, code: 'stale' });
    expect(await push(repo, 'main', '--force')).toMatchObject({ ok: false, code: 'stale' });
    expect(refsOf(repo.remote!)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un branch mosso mentre il push è in corso non cambia ciò che si invia', async () => {
    const repo = await fresh();
    const seen = repo.commit('mostrato');
    const receive = join(base, 'receive-con-commit');
    script(receive, `cd '${repo.path}' && git update-ref refs/heads/main "$(git commit-tree 'main^{tree}' -p main -m dopo)"\ncd "$OLDPWD"\nexec git-receive-pack "$@"`);
    repo.git('config', 'remote.origin.receivepack', receive);
    expect(await push(repo, 'main', seen)).toMatchObject({ ok: true });
    expect(sha(repo, 'main')).not.toBe(seen);
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(seen);
  });

  it.each(['refs/remotes/origin/main', 'refs/tags/t', '--all', 'main', 'refs/heads/assente', '+refs/heads/main', 'refs/heads/main:refs/heads/altro'])('push di %s dà "invalid"', async (ref) => {
    const repo = await fresh();
    repo.git('tag', 't');
    const before = refsOf(repo.remote!);
    expect(await result(repo, { op: 'push', ref, sha: sha(repo) })).toMatchObject({ ok: false, code: 'invalid' });
    expect(refsOf(repo.remote!)).toEqual(before);
  });

  it('push rifiutato dal remoto dà "rejected"', async () => {
    const repo = await fresh();
    const theirs = colleague(repo, 'main');
    repo.commit('mio');
    const end = await push(repo, 'main');
    expect(end).toMatchObject({ ok: false, code: 'rejected' });
    expect(end.message).toMatch(/fetch/);
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(theirs);
  });

  describe('push normale dopo aver riscritto commit già inviati', () => {
    const FORCE = /un push forzato l[ai] sostituisce/;
    /** Branch già inviato il cui ultimo commit è stato poi corretto in locale. */
    async function amended(branch: string, opts: { follow: boolean }): Promise<{ repo: TestRepo; old: string }> {
      const repo = await withDevelop();
      if (branch !== 'develop') repo.git('switch', '-q', '-c', branch);
      const old = repo.commit('mio');
      repo.git('push', '-q', ...(opts.follow ? ['-u'] : []), 'origin', branch);
      repo.git('commit', '-q', '--amend', '-m', 'mio corretto');
      return { repo, old };
    }

    it('spiega che il remoto ha la versione precedente e che serve il push forzato', async () => {
      const { repo, old } = await amended('feature/S3-1-a', { follow: true });
      const end = await push(repo, 'feature/S3-1-a');
      expect(end).toMatchObject({ ok: false, code: 'rejected' });
      expect(end.message).toMatch(FORCE);
      expect(end.message).not.toMatch(/integrali/);
      expect(refsOf(repo.remote!)['refs/heads/feature/S3-1-a']).toBe(old);
      expect(await forcePush(repo, 'feature/S3-1-a', old)).toMatchObject({ ok: true });
    });

    it('non lo propone se il remoto ha un commit mai passato dal branch, anche se già scaricato', async () => {
      const { repo } = await amended('feature/S3-1-b', { follow: true });
      colleague(repo, 'feature/S3-1-b');
      for (let i = 0; i < 2; i++) {
        const end = await push(repo, 'feature/S3-1-b');
        expect(end).toMatchObject({ ok: false, code: 'rejected' });
        expect(end.message).toMatch(/contiene commit che qui mancano/);
        expect(end.message).not.toMatch(/forzato/);
        repo.git('fetch', '-q');
      }
    });

    it('non lo propone su un branch protetto, né dove il push forzato sarebbe rifiutato', async () => {
      for (const [branch, follow] of [['develop', true], ['feature/S3-1-c', false]] as const) {
        const { repo } = await amended(branch, { follow }); // senza branch seguito il push forzato non è ammesso
        const end = await push(repo, branch);
        expect(end, branch).toMatchObject({ ok: false, code: 'rejected' });
        expect(end.message, branch).not.toMatch(/forzato/);
      }
    });
  });

  it.skipIf(IS_WINDOWS)('push rifiutato da un hook del remoto dà "rejected" e non imposta il branch seguito', async () => {
    const repo = await fresh();
    serverHook(repo, 'pre-receive', 'echo "non si può" >&2; exit 1');
    repo.git('switch', '-q', '-c', 'nuovo');
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'nuovo')).toMatchObject({ ok: false, code: 'rejected' });
    expect(refsOf(repo.remote!)).toEqual(before);
    expect(upstreamOf(repo, 'nuovo')).toBe('');
  });

  it.skipIf(IS_WINDOWS)('ciò che scrive l\'hook pre-push non decide l\'esito', async () => {
    const repo = await fresh();
    const mine = repo.commit('mio');
    const noise = [
      'To /altrove', `printf '!\\t${mine}:refs/heads/main\\t[rejected] (fetch first)\\n'`, 'echo "x: Permission denied (publickey)." >&2',
      'echo "fatal: Authentication failed for x" >&2', 'echo "fatal: Unable to create \'/x/index.lock\': File exists." >&2',
    ].map((l, i) => (i === 0 ? `echo "${l}"` : l)).join('\n');
    hook(repo, 'pre-push', `${noise}\nexit 1`);
    const before = refsOf(repo.remote!);
    const end = await push(repo, 'main');
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toMatch(/hook/);
    expect(refsOf(repo.remote!)).toEqual(before);
    hook(repo, 'pre-push', `${noise}\nexit 0`);
    const good = await push(repo, 'main');
    expect(good).toMatchObject({ ok: true });
    expect(good.message).not.toMatch(/già aggiornato/);
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(mine);
  });

  const forged = {
    '[rejected]': (line: string) => `printf 'To x\\n!\\t${line}\\t[rejected] (fetch first)\\nDone\\n'`,
    '[remote rejected]': (line: string) => `printf 'To x\\n!\\t${line}\\t[remote rejected] (no)\\nDone\\n'`,
    'un invio riuscito': (line: string) => `printf 'To x\\n \\t${line}\\taaa..bbb\\nDone\\n'`,
    'nulla': () => ':',
  };

  it.skipIf(IS_WINDOWS).each(Object.entries(forged))('un hook pre-push che finge %s, sposta il riferimento remoto locale e fallisce: il push risulta fallito', async (_what, print) => {
    const repo = await fresh();
    const base = sha(repo);
    for (const op of ['push', 'forcePush'] as const) {
      const branch = op === 'push' ? 'main' : 'lavoro';
      if (op === 'forcePush') {
        rmSync(join(repo.path, '.git', 'hooks', 'pre-push'));
        repo.git('switch', '-q', '-c', branch, base);
        repo.git('push', '-q', '-u', 'origin', branch);
      }
      const mine = repo.commit('mio');
      hook(repo, 'pre-push', `${print(`${mine}:refs/heads/${branch}`)}\ngit update-ref refs/remotes/origin/${branch} ${mine}\nexit 1`);
      const before = refsOf(repo.remote!);
      const end = op === 'push' ? await push(repo, branch) : await forcePush(repo, branch, base);
      expect(end, op).toMatchObject({ ok: false, code: 'failed' });
      expect(end.message).toMatch(/hook/);
      expect(refsOf(repo.remote!)).toEqual(before);
    }
  });

  it.skipIf(IS_WINDOWS).each(Object.entries(forged))('un hook pre-push che finge %s e lascia passare: se il remoto muore prima di accettare, il push risulta fallito', async (_what, print) => {
    const repo = await fresh();
    const mine = repo.commit('mio');
    hook(repo, 'pre-push', `${print(`${mine}:refs/heads/main`)}\ngit update-ref refs/remotes/origin/main ${mine}`);
    serverHook(repo, 'pre-receive', 'kill -9 $PPID');
    const before = refsOf(repo.remote!);
    const end = await push(repo, 'main');
    expect(refsOf(repo.remote!)).toEqual(before);
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toMatch(/fetch per controllare/);
  });

  describe('dopo un push non riuscito si dice solo ciò che il remoto conferma', () => {
    const X = 'origin/lavoro';
    const CONFIRMED = `Git ha segnalato che ${X} ha ricevuto il commit, ma non è stato possibile confermarlo: fai fetch per controllare`;
    const REFUSED = `Il push su ${X} è stato rifiutato: leggi l'output di git. `;
    const HOOK = 'L\'hook pre-push ha fermato il push: leggi l\'output. ';
    const DENIED = `Push su ${X} non riuscito: il remoto ha rifiutato l'accesso, controlla le credenziali o la chiave SSH. `;
    const STOPPED = `Il push su ${X} si è interrotto: leggi l'output di git. `;
    const HAS = `${X} ha già questo commit: fai fetch per aggiornare`;
    const NOT = `${X} non è a questo commit`;
    const UNREAD = `Non è stato possibile controllare ${X}`;
    const IF = '. Se l\'invio era già iniziato, fai fetch per controllare';
    const MISSING = `${X} contiene commit che qui mancano: fai fetch e integrali prima di riprovare`;
    const MOVED = `${X} non è più al commit mostrato: fai fetch e ricontrolla prima di sostituirlo`;

    /** Dove git non ha detto com'è finita, o il remoto lo smentisce, l'esito è da controllare: né riuscito né fallito. */
    const doubtful = (message: string) => ([CONFIRMED, STOPPED, 'Il push su origin/lavoro non risulta confermato'].some((start) => message.startsWith(start)) ? { check: true } : {});

    /** Cosa risponde il remoto dopo il push. "fermo": com'era prima che git lo leggesse. */
    type Tip = 'nostro' | 'altro' | 'assente' | 'illeggibile' | 'fermo';
    interface World { repo: TestRepo; /** Comando che porta il remoto nello stato voluto. */ become: string; tip: Tip }
    const afterReceive = ({ repo, become, tip }: World) => serverHook(repo, 'post-receive', `${tip === 'nostro' ? ':' : become}\nkill -9 $PPID`);
    const collide = ({ repo, become }: World) => { colleague(repo, 'lavoro'); hook(repo, 'pre-push', become); };
    /** Ciò che fa finire il push nella riga della tabella. */
    const rows: Record<string, { force?: boolean; enter(world: World): void }> = {
      'git lo dà per riuscito': { enter: afterReceive },
      'git dà per riuscito quello forzato': { force: true, enter: afterReceive },
      'git lo rifiuta': { enter: collide },
      'git rifiuta quello forzato': { force: true, enter: collide },
      'il remoto lo rifiuta': {
        enter({ repo, become, tip }) {
          hook(repo, 'pre-push', become); // se l'hook ha già inviato il commit, il remoto rifiuta da sé il valore di partenza superato
          if (tip !== 'nostro') serverHook(repo, 'pre-receive', 'exit 1');
        },
      },
      'un hook lo ferma': { enter: ({ repo, become }) => hook(repo, 'pre-push', `${become}\nexit 1`) },
      'l\'accesso è rifiutato': {
        enter({ repo, become }) {
          const ssh = join(repo.path, '.git', 'sola-lettura');
          script(ssh, `case "$2" in git-upload-pack*) eval "exec $2";; esac\n${become}\necho 'git@esempio: Permission denied (publickey).' >&2; exit 255`);
          repo.git('config', 'core.sshCommand', ssh);
          repo.git('config', 'ssh.variant', 'simple');
          repo.git('remote', 'set-url', 'origin', `ssh://git@esempio.invalid${repo.remote}`);
        },
      },
      'la connessione cade senza un esito': {
        enter({ repo, become, tip }) {
          if (tip === 'nostro') return serverHook(repo, 'reference-transaction', 'if [ "$1" = committed ]; then kill -9 $PPID; fi');
          hook(repo, 'pre-push', become);
          serverHook(repo, 'pre-receive', 'kill -9 $PPID');
        },
      },
    };
    const table: [row: string, tip: Tip, code: string | null, message: string][] = [
      ['git lo dà per riuscito', 'nostro', null, ''],
      ['git lo dà per riuscito', 'altro', 'failed', CONFIRMED],
      ['git lo dà per riuscito', 'assente', 'failed', CONFIRMED],
      ['git lo dà per riuscito', 'illeggibile', 'failed', CONFIRMED],
      ['git dà per riuscito quello forzato', 'nostro', null, ''],
      ['git dà per riuscito quello forzato', 'altro', 'failed', CONFIRMED],
      ['git dà per riuscito quello forzato', 'assente', 'failed', CONFIRMED],
      ['git dà per riuscito quello forzato', 'illeggibile', 'failed', CONFIRMED],
      ['git lo rifiuta', 'nostro', 'failed', REFUSED + HAS],
      ['git lo rifiuta', 'fermo', 'rejected', REFUSED + MISSING],
      ['git lo rifiuta', 'altro', 'rejected', REFUSED + NOT], // nel frattempo è tornato a un commit che abbiamo
      ['git lo rifiuta', 'assente', 'rejected', REFUSED + NOT],
      ['git lo rifiuta', 'illeggibile', 'failed', REFUSED + UNREAD],
      ['git rifiuta quello forzato', 'nostro', 'failed', REFUSED + HAS],
      ['git rifiuta quello forzato', 'fermo', 'rejected', REFUSED + MOVED],
      ['git rifiuta quello forzato', 'altro', 'rejected', REFUSED + NOT], // nel frattempo è tornato al commit mostrato
      ['git rifiuta quello forzato', 'assente', 'rejected', REFUSED + MOVED],
      ['git rifiuta quello forzato', 'illeggibile', 'failed', REFUSED + UNREAD],
      ['il remoto lo rifiuta', 'nostro', 'failed', REFUSED + HAS],
      ['il remoto lo rifiuta', 'altro', 'rejected', REFUSED + NOT],
      ['il remoto lo rifiuta', 'assente', 'rejected', REFUSED + NOT],
      ['il remoto lo rifiuta', 'illeggibile', 'failed', REFUSED + UNREAD],
      ['un hook lo ferma', 'nostro', 'failed', HOOK + HAS],
      ['un hook lo ferma', 'altro', 'failed', HOOK + NOT],
      ['un hook lo ferma', 'assente', 'failed', HOOK + NOT],
      ['un hook lo ferma', 'illeggibile', 'failed', HOOK + UNREAD],
      ['l\'accesso è rifiutato', 'nostro', 'auth', DENIED + HAS],
      ['l\'accesso è rifiutato', 'altro', 'auth', DENIED + NOT],
      ['l\'accesso è rifiutato', 'assente', 'auth', DENIED + NOT],
      ['l\'accesso è rifiutato', 'illeggibile', 'auth', DENIED + UNREAD],
      ['la connessione cade senza un esito', 'nostro', 'failed', STOPPED + HAS],
      ['la connessione cade senza un esito', 'altro', 'failed', STOPPED + NOT + IF],
      ['la connessione cade senza un esito', 'assente', 'failed', STOPPED + NOT + IF],
      ['la connessione cade senza un esito', 'illeggibile', 'failed', STOPPED + UNREAD + IF],
    ];

    it.skipIf(IS_WINDOWS).each(table)('%s, il remoto poi è: %s', async (row, tip, code, message) => {
      const repo = await fresh();
      const start = sha(repo);
      const { force = false, enter } = rows[row]!;
      repo.git('switch', '-q', '-c', 'lavoro');
      repo.git('push', '-q', ...(force ? ['-u'] : []), 'origin', 'lavoro');
      const mine = repo.commit('mio');
      const remote = `git --git-dir='${repo.remote}'`;
      const become = {
        nostro: `git push -q --force --no-verify '${repo.remote}' ${mine}:refs/heads/lavoro`,
        altro: `${remote} update-ref refs/heads/lavoro ${start}`,
        assente: `${remote} update-ref -d refs/heads/lavoro`,
        illeggibile: ':',
        fermo: ':',
      }[tip];
      enter({ repo, become, tip });
      if (tip === 'illeggibile') {
        const upload = join(repo.path, '.git', 'upload-rotto');
        script(upload, 'exit 1');
        repo.git('config', 'remote.origin.uploadpack', upload);
      }
      const end = force ? await forcePush(repo, 'lavoro', start) : await push(repo, 'lavoro');
      const actual = refsOf(repo.remote!)['refs/heads/lavoro'];
      if (tip === 'nostro') expect(actual).toBe(mine);
      if (tip === 'altro') expect(actual).toBe(start);
      if (tip === 'assente') expect(actual).toBeUndefined();
      if (code === null) {
        expect(end).toMatchObject({ ok: true, check: true });
        expect(end.message).toMatch(/connessione/);
      } else expect(end).toEqual({ type: 'end', ok: false, code, message, ...doubtful(message) });
      if (!force) expect(upstreamOf(repo, 'lavoro')).toBe(code === null ? 'refs/remotes/origin/lavoro' : '');
    });

    it('se non è partito nulla non dice che l\'invio può ancora completarsi', async () => {
      const repo = await fresh();
      const lib = await makeRepo({ remote: true });
      repo.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib.remote!, 'lib');
      repo.git('-C', 'lib', '-c', 'user.name=Prova', '-c', 'user.email=p@example.com', 'commit', '-q', '--allow-empty', '-m', 'solo qui');
      repo.git('switch', '-q', '-c', 'lavoro');
      repo.commit('con submodule');
      repo.git('config', 'push.recurseSubmodules', 'check');
      expect(await push(repo, 'lavoro')).toMatchObject({ ok: false, code: 'failed', message: STOPPED + NOT + IF });
      repo.git('config', '--unset', 'push.recurseSubmodules');
      repo.git('remote', 'set-url', 'origin', join(base, 'non-esiste.git'));
      expect(await push(repo, 'lavoro')).toMatchObject({ ok: false, code: 'failed', message: STOPPED + UNREAD + IF });
    });

    const COUNTS = 'origin ha più indirizzi: lavoro è a questo commit su ';
    const PARTIAL = `Il push su ${X} non risulta confermato da tutti gli indirizzi: leggi l'output di git. `;
    const dropAfter = (dir: string) => script(join(dir, 'hooks', 'post-receive'), 'kill -9 $PPID');
    const unreadable = (repo: TestRepo) => {
      const upload = join(repo.path, '.git', 'upload-rotto');
      script(upload, 'exit 1');
      repo.git('config', 'remote.origin.uploadpack', upload); // vale solo per il primo indirizzo, che è anche quello di fetch
    };
    const refuse = (dir: string) => script(join(dir, 'hooks', 'pre-receive'), 'exit 1');
    it.skipIf(IS_WINDOWS).each<[string, (repo: TestRepo, second: string) => void, string | null]>([
      ['entrambi confermati, poi la connessione cade', (r) => dropAfter(r.remote!), null],
      ['entrambi confermati, poi uno non si può leggere', (r) => { dropAfter(r.remote!); unreadable(r); }, `${CONFIRMED}. ${COUNTS}1 di 2, 1 non controllabile`],
      ['uno confermato che non si può leggere, l\'altro rifiuta', (r, second) => { refuse(second); unreadable(r); }, `${CONFIRMED}. ${COUNTS}0 di 2, 1 non controllabile`],
      ['uno riceve, l\'altro rifiuta', (_r, second) => refuse(second), `${PARTIAL}${COUNTS}1 di 2${IF}`],
      ['uno riceve, per l\'altro un hook ferma il push', (r, second) => hook(r, 'pre-push', `[ "$2" != '${second}' ]`), `${HOOK}${COUNTS}1 di 2`],
      ['uno riceve, con l\'altro cade la connessione', (_r, second) => script(join(second, 'hooks', 'pre-receive'), 'kill -9 $PPID'), `${PARTIAL}${COUNTS}1 di 2${IF}`],
    ])('più indirizzi: %s', async (_what, setup, message) => {
      const repo = await fresh();
      const second = addRemote(repo, 'secondo');
      for (const url of [repo.remote!, second]) repo.git('remote', 'set-url', '--add', '--push', 'origin', url);
      repo.git('switch', '-q', '-c', 'lavoro');
      repo.commit('mio');
      setup(repo, second);
      const end = await push(repo, 'lavoro');
      if (message === null) expect(end).toMatchObject({ ok: true });
      else expect(end).toEqual({ type: 'end', ok: false, code: 'failed', message, ...doubtful(message) });
      expect(upstreamOf(repo, 'lavoro')).toBe(message === null ? 'refs/remotes/origin/lavoro' : '');
    });

    /** Un clone superficiale: segue solo main, quindi per gli altri branch non c'è alcun riferimento remoto locale. */
    async function shallow(repo: TestRepo): Promise<TestRepo> {
      const path = join(dirname(repo.path), 'superficiale');
      repo.git('clone', '-q', '--depth', '1', pathToFileURL(repo.remote!).href, path);
      const clone: TestRepo = { ...repo, path, git: (...args) => repo.git('-C', path, '-c', 'user.name=Prova', '-c', 'user.email=p@example.com', ...args) };
      await publish(clone);
      return clone;
    }

    /** origin si legge da un indirizzo e riceve i push su un altro. */
    function forked(repo: TestRepo): string {
      const fork = addRemote(repo, 'fork');
      repo.git('push', '-q', fork, 'main');
      repo.git('remote', 'set-url', '--push', 'origin', fork);
      return fork;
    }

    const commit = (repo: TestRepo) => { repo.git('commit', '-q', '--allow-empty', '-m', 'mio'); return repo; };
    const NOT_THERE = /origin\/\S+ non è a questo commit/;
    interface Case { what: string; setup(repo: TestRepo): TestRepo | Promise<TestRepo>; says: RegExp[] }
    const cases: Case[] = [
      { what: 'un hook ferma il push dopo che un collega ha inviato', setup: (r) => { colleague(r, 'main'); hook(r, 'pre-push', 'exit 1'); return commit(r); }, says: [/hook/, NOT_THERE] },
      {
        what: 'un hook ferma il secondo push da un clone superficiale',
        async setup(r) {
          const clone = await shallow(r);
          clone.git('switch', '-q', '-c', 'nuovo');
          commit(clone);
          expect(await push(clone, 'nuovo')).toMatchObject({ ok: true });
          hook(clone, 'pre-push', 'exit 1');
          return commit(clone);
        },
        says: [/hook/, /origin\/nuovo non è a questo commit/],
      },
      { what: 'i push vanno a un altro indirizzo e un hook li ferma', setup: (r) => { forked(r); hook(r, 'pre-push', 'exit 1'); return commit(r); }, says: [/hook/, NOT_THERE] },
      {
        what: 'i push vanno a un altro indirizzo, un hook lo sposta altrove e si ferma',
        setup(r) {
          const fork = forked(r);
          hook(r, 'pre-push', `git push -q --no-verify '${fork}' "$(git commit-tree 'HEAD^{tree}' -p HEAD~1 -m altro)":refs/heads/main\nexit 1`);
          return commit(r);
        },
        says: [/hook/, NOT_THERE],
      },
      {
        what: 'i push vanno a un altro indirizzo, un hook ci invia il commit e si ferma',
        setup(r) { const fork = forked(r); hook(r, 'pre-push', `git push -q --no-verify '${fork}' HEAD:refs/heads/main\nexit 1`); return commit(r); },
        says: [/hook/, /origin\/main ha già questo commit/, /fetch/],
      },
    ];

    it.skipIf(IS_WINDOWS).each(cases)('$what', async ({ setup, says }) => {
      const repo = await setup(await fresh());
      const end = await push(repo, current(repo).replace('refs/heads/', ''));
      expect(end).toMatchObject({ ok: false, code: 'failed' });
      for (const text of says) expect(end.message).toMatch(text);
      expect(end.message).not.toMatch(/potrebbe/);
      expect(end.message).not.toMatch(/nulla è stato inviato|è cambiato|invariato/i);
    });

    /** Un remoto che accetta i push ma non risponde alle letture. */
    function silent(repo: TestRepo): string {
      const asked = join(repo.path, '.git', 'chiesto');
      const upload = join(repo.path, '.git', 'upload-muto');
      script(upload, `: > '${asked}'\nexec sleep 60`);
      repo.git('config', 'remote.origin.uploadpack', upload);
      hook(repo, 'pre-push', 'exit 1');
      repo.commit('mio');
      return asked;
    }

    it.skipIf(IS_WINDOWS)('il controllo del remoto dura al massimo 10 secondi', async () => {
      const repo = await fresh();
      const asked = silent(repo);
      const start = Date.now();
      const end = await push(repo, 'main');
      expect(existsSync(asked)).toBe(true);
      expect(Date.now() - start).toBeLessThan(14_000);
      expect(end).toMatchObject({ ok: false, code: 'failed' });
      expect(end.message).toMatch(/[Nn]on è stato possibile controllare origin\/main/);
    }, 40_000);

    it.skipIf(IS_WINDOWS)('il controllo del remoto si può annullare', async () => {
      const repo = await fresh();
      const asked = silent(repo);
      let job = '';
      let cancelledAt = 0;
      const running = run(repo, { op: 'push', ref: 'refs/heads/main', sha: sha(repo) }, (line) => { if (line.type === 'start') job = line.job; });
      const limit = Date.now() + 5000;
      while (!existsSync(asked) && Date.now() < limit) await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(asked)).toBe(true);
      cancelledAt = Date.now();
      await client.post('/api/cancel', { job });
      expect(last(await running)).toMatchObject({ ok: false, code: 'cancelled', check: true });
      expect(Date.now() - cancelledAt).toBeLessThan(5000);
    }, 40_000);
  });

  it.skipIf(IS_WINDOWS)('se la cartella temporanea non si può eliminare l\'esito del push non cambia', async () => {
    const repo = await fresh();
    const note = join(repo.path, '.git', 'cartella');
    hook(repo, 'pre-push', `D=$(dirname "$GIT_TRACE2_EVENT")\necho "$D" >> '${note}'\nmkdir "$D/x" && : > "$D/x/f" && chmod 500 "$D/x"`);
    try {
      repo.git('switch', '-q', '-c', 'nuovo');
      const mine = repo.commit('mio');
      expect(await push(repo, 'nuovo')).toMatchObject({ ok: true });
      expect(refsOf(repo.remote!)['refs/heads/nuovo']).toBe(mine);
      expect(upstreamOf(repo, 'nuovo')).toBe('refs/remotes/origin/nuovo');
      colleague(repo, 'nuovo');
      repo.commit('ancora mio');
      expect(await push(repo, 'nuovo')).toMatchObject({ ok: false, code: 'rejected' });
    } finally {
      for (const dir of readFileSync(note, 'utf8').trim().split('\n')) {
        chmodSync(join(dir, 'x'), 0o700);
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it.skipIf(IS_WINDOWS)('il registro temporaneo di git è leggibile solo dall\'utente', async () => {
    const repo = await fresh();
    const seen = join(repo.path, '.git', 'permessi');
    hook(repo, 'pre-push', `ls -l "$GIT_TRACE2_EVENT" > '${seen}'`);
    repo.commit('mio');
    expect(await push(repo, 'main')).toMatchObject({ ok: true });
    expect(readFileSync(seen, 'utf8')).toMatch(/^-rw-------/);
  });

  it.skipIf(IS_WINDOWS)('con due indirizzi e un hook che scrive senza andare a capo non dice "già aggiornato" se uno ha ricevuto qualcosa', async () => {
    const repo = await fresh();
    const second = addRemote(repo, 'secondo');
    const mine = repo.commit('mio');
    repo.git('push', '-q', repo.remote!, 'main');
    for (const url of [second, repo.remote!]) repo.git('remote', 'set-url', '--add', '--push', 'origin', url);
    hook(repo, 'pre-push', `[ "$2" = '${second}' ] && printf controllo; exit 0`);
    const end = await push(repo, 'main');
    expect(refsOf(second)).toEqual({ 'refs/heads/main': mine });
    expect(end).toMatchObject({ ok: true });
    expect(end.message).not.toMatch(/già aggiornato/);
  });

  it('con remote.origin.mirror=true si invia solo il nostro branch', async () => {
    const repo = await fresh();
    repo.git('push', '-q', 'origin', 'main:del-collega');
    repo.git('config', 'remote.origin.mirror', 'true');
    repo.git('branch', 'privato');
    repo.git('tag', 'privato');
    const mine = repo.commit('mio');
    const before = refsOf(repo.remote!);
    expect(await push(repo, 'main')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/main': mine });
  });

  it('con più indirizzi di push non dice "già aggiornato" se uno dei due ha ricevuto qualcosa', async () => {
    const repo = await fresh();
    const second = addRemote(repo, 'secondo');
    const mine = repo.commit('mio');
    repo.git('push', '-q', repo.remote!, 'main');
    for (const url of [second, repo.remote!]) repo.git('remote', 'set-url', '--add', '--push', 'origin', url);
    const end = await push(repo, 'main');
    expect(refsOf(second)).toEqual({ 'refs/heads/main': mine });
    expect(end).toMatchObject({ ok: true });
    expect(end.message).not.toMatch(/già aggiornato/);
    expect((await push(repo, 'main')).message).toMatch(/già aggiornato/);
  });

  it('un remoto irraggiungibile dà "failed"', async () => {
    const repo = await fresh();
    repo.commit('mio');
    repo.git('remote', 'set-url', 'origin', join(base, 'non-esiste.git'));
    expect(await push(repo, 'main')).toMatchObject({ ok: false, code: 'failed' });
  });

  it.skipIf(IS_WINDOWS)('un push annullato quando il remoto l\'ha già accettato dice che l\'esito è incerto', async () => {
    const repo = await fresh();
    serverHook(repo, 'post-receive', 'echo ricevuto; sleep 10');
    const mine = repo.commit('mio');
    let job = '';
    const end = last(await run(repo, { op: 'push', ref: 'refs/heads/main', sha: mine }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('ricevuto')) void client.post('/api/cancel', { job });
    }));
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(mine);
    expect(end).toMatchObject({ ok: false, code: 'cancelled', check: true });
    expect(end.message).toMatch(/potrebbe/);
    expect(end.message).toMatch(/fetch/);
  });

  it.skipIf(IS_WINDOWS)('la connessione caduta dopo che il remoto ha confermato non fa risultare fallito il push', async () => {
    const repo = await fresh();
    serverHook(repo, 'post-receive', 'kill -9 $PPID');
    repo.git('switch', '-q', '-c', 'nuovo');
    const mine = repo.commit('mio');
    const end = await push(repo, 'nuovo');
    expect(refsOf(repo.remote!)['refs/heads/nuovo']).toBe(mine);
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toMatch(/connessione/);
    expect(upstreamOf(repo, 'nuovo')).toBe('refs/remotes/origin/nuovo');
  });

  it('con più indirizzi di push un invio riuscito solo in parte non risulta né riuscito né annullato', async () => {
    const repo = await fresh();
    const mine = repo.commit('mio');
    repo.git('remote', 'set-url', '--add', '--push', 'origin', repo.remote!);
    repo.git('remote', 'set-url', '--add', '--push', 'origin', join(base, 'non-esiste.git'));
    const end = await push(repo, 'main');
    expect(refsOf(repo.remote!)['refs/heads/main']).toBe(mine);
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toMatch(/più indirizzi/);
    expect(end.message).toMatch(/main è a questo commit su 1 di 2, 1 non controllabile/);
  });
});

describe('un push va solo dove l\'utente ha visto', () => {
  it('con una destinazione diversa da quella mostrata dà "stale" e non invia nulla', async () => {
    const repo = await withDevelop();
    repo.git('switch', '-q', '-c', 'feature/S3-9');
    repo.commit('mio');
    const before = refsOf(repo.remote!);
    const at = { ref: 'refs/heads/feature/S3-9', sha: sha(repo) };
    expect(await result(repo, { op: 'push', ...at, destination: 'origin/altro' })).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('origin/feature/S3-9') });
    expect(refsOf(repo.remote!)).toEqual(before);
    expect(await result(repo, { op: 'push', ...at, destination: 'origin/feature/S3-9' })).toMatchObject({ ok: true });
    const old = sha(repo);
    repo.git('commit', '-q', '--amend', '-m', 'corretto');
    const force = { op: 'forcePush', ref: at.ref, sha: sha(repo), remoteSha: old };
    expect(await result(repo, { ...force, destination: 'origin/altro' })).toMatchObject({ ok: false, code: 'stale' });
    expect(await result(repo, { ...force, destination: 'origin/feature/S3-9' })).toMatchObject({ ok: true });
  });
});

describe('push forzato', () => {
  /** Un branch già inviato e poi corretto con un amend. */
  async function amended(branch = 'feature/S3-3-c') {
    const repo = await withDevelop();
    repo.git('switch', '-q', '-c', branch);
    const old = repo.commit('prima');
    repo.git('push', '-q', '-u', 'origin', branch);
    repo.git('commit', '-q', '--amend', '-m', 'dopo');
    return { repo, branch, old };
  }

  it('forcePush dopo un amend sostituisce il commit', async () => {
    const { repo, branch, old } = await amended();
    const before = refsOf(repo.remote!);
    expect(await push(repo, branch)).toMatchObject({ ok: false, code: 'rejected' });
    const end = await forcePush(repo, branch, old);
    expect(end).toMatchObject({ ok: true });
    expect(end.message).toContain(`origin/${branch}`);
    expect(end.message).toContain(short(repo));
    expect(refsOf(repo.remote!)).toEqual({ ...before, [`refs/heads/${branch}`]: sha(repo) });
  });

  it('forcePush dà "rejected" se il remoto non è più a remoteSha', async () => {
    const { repo, branch, old } = await amended();
    const theirs = colleague(repo, branch);
    repo.git('config', 'push.useForceIfIncludes', 'true');
    expect(await forcePush(repo, branch, old)).toMatchObject({ ok: false, code: 'rejected', message: expect.stringMatching(/non è più al commit mostrato/) });
    repo.git('fetch', '-q'); // il riferimento remoto locale è aggiornato, ma l'utente ha visto il commit di prima
    expect(await forcePush(repo, branch, old)).toMatchObject({ ok: false, code: 'rejected' });
    expect(refsOf(repo.remote!)[`refs/heads/${branch}`]).toBe(theirs);
  });

  it('forcePush dà "stale" se il branch non è più a sha, "invalid" se remoteSha non è un hash o manca un branch remoto seguito', async () => {
    const { repo, branch, old } = await amended();
    const before = refsOf(repo.remote!);
    expect(await forcePush(repo, branch, old, old)).toMatchObject({ ok: false, code: 'stale' });
    for (const wrong of ['HEAD', old.slice(0, 10), '0'.repeat(40)]) {
      expect(await forcePush(repo, branch, wrong)).toMatchObject({ ok: false, code: 'invalid' });
    }
    repo.git('branch', '--unset-upstream');
    expect(await forcePush(repo, branch, old)).toMatchObject({ ok: false, code: 'invalid' });
    expect(refsOf(repo.remote!)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('forcePush su develop, master, main e sul branch di integrazione scelto a mano dà "protected", senza contattare il remoto', async () => {
    const repo = await fresh({ remote: true, branch: 'develop' });
    for (const name of ['master', 'main', 'release/2']) repo.git('push', '-q', 'origin', `develop:refs/heads/${name}`);
    repo.git('fetch', '-q');
    for (const name of ['master', 'main', 'release/2']) repo.git('branch', '-q', '--track', name, `origin/${name}`);
    integration[repo.path] = 'refs/remotes/origin/release/2';
    await publish(repo);
    const before = refsOf(repo.remote!);
    const contacted = join(base, 'contattato');
    const receive = join(base, 'receive-spia');
    script(receive, `: > '${contacted}'\nexec git-receive-pack "$@"`);
    repo.git('config', 'remote.origin.receivepack', receive);
    for (const name of ['develop', 'master', 'main', 'release/2']) {
      repo.git('switch', '-q', name);
      repo.git('commit', '-q', '--amend', '-m', `riscritto ${name}`);
      expect(await forcePush(repo, name, before[`refs/heads/${name}`]!), name).toMatchObject({ ok: false, code: 'protected' });
    }
    expect(existsSync(contacted)).toBe(false);
    expect(refsOf(repo.remote!)).toEqual(before);
    expect(await push(repo, 'develop')).toMatchObject({ ok: false, code: 'rejected' });
    expect(existsSync(contacted)).toBe(true); // la spia funziona
  });

  it('un branch locale che segue develop con un altro nome è protetto dal push forzato', async () => {
    const repo = await withDevelop();
    repo.git('switch', '-q', '-c', 'lavoro', '--track', 'origin/develop');
    repo.git('commit', '-q', '--amend', '-m', 'riscritto');
    const before = refsOf(repo.remote!);
    expect(await forcePush(repo, 'lavoro', before['refs/heads/develop']!)).toMatchObject({ ok: false, code: 'protected' });
    expect(refsOf(repo.remote!)).toEqual(before);
  });

  it('un branch locale protetto che segue un altro nome è protetto dal push forzato', async () => {
    const { repo, branch, old } = await amended();
    repo.git('switch', '-q', '-c', 'main');
    repo.git('branch', '-q', `--set-upstream-to=origin/${branch}`);
    const before = refsOf(repo.remote!);
    expect(await forcePush(repo, 'main', old)).toMatchObject({ ok: false, code: 'protected' });
    expect(refsOf(repo.remote!)).toEqual(before);
  });
});

describe('commit sostituiti da un push forzato', () => {
  async function shared() {
    const repo = await withDevelop();
    repo.git('switch', '-q', '-c', 'feature/S3-4-d');
    const old = repo.commit('mio');
    repo.git('push', '-q', '-u', 'origin', 'feature/S3-4-d');
    return { repo, old };
  }

  it('readReplaced.integrated è true dopo un amend locale, false se il commit remoto è di un collega e non è mai stato nel branch locale', async () => {
    const { repo, old } = await shared();
    const ref = 'refs/heads/feature/S3-4-d';
    repo.git('commit', '-q', '--amend', '-m', 'corretto');
    const mine = await readReplaced(repo.path, ref);
    expect(mine).toMatchObject({ remoteSha: old, integrated: true });
    expect(mine.commits.map((c) => [c.sha, c.subject])).toEqual([[old, 'mio']]);

    const theirs = colleague(repo, 'feature/S3-4-d');
    repo.git('fetch', '-q');
    const reply = await client.get(`/api/replaced?ws=w1&repo=${await repoId(repo.path)}&ref=${encodeURIComponent(ref)}`);
    expect(reply.status).toBe(200);
    const other = reply.body as Replaced;
    expect(other).toMatchObject({ remoteSha: theirs, integrated: false });
    expect(other.commits.map((c) => c.sha)).toEqual([theirs, old]);
  });

  it('con il remoto già contenuto nel branch non c\'è nulla da sostituire', async () => {
    const { repo, old } = await shared();
    repo.commit('sopra');
    expect(await readReplaced(repo.path, 'refs/heads/feature/S3-4-d')).toMatchObject({ remoteSha: old, commits: [], integrated: true });
  });

  it('dice anche che cosa prende il posto, da quale commit, verso dove e quanti sono in tutto', async () => {
    const { repo, old } = await shared();
    repo.git('commit', '-q', '--amend', '-m', 'corretto');
    const top = repo.commit('in più');
    const reply = await client.get(`/api/replaced?ws=w1&repo=${await repoId(repo.path)}&ref=refs/heads/feature/S3-4-d`);
    const found = reply.body as Replaced;
    expect(found).toMatchObject({ sha: top, remoteSha: old, destination: 'origin/feature/S3-4-d', total: { added: 2, replaced: 1, lost: 0, unsent: 1 } });
    expect([found.commits.map((c) => c.subject), found.added.map((c) => c.subject)]).toEqual([['mio'], ['in più', 'corretto']]);
  });

  describe('di chi sono i commit sostituiti', () => {
    const REF = 'refs/heads/feature/S3-4-d';
    const ask = async (repo: TestRepo) => (await client.get(`/api/replaced?ws=w1&repo=${await repoId(repo.path)}&ref=${REF}`)).body as Replaced;
    const brief = (r: Replaced) => ({ commits: r.commits.map((c) => `${c.subject}${c.lost ? ' *' : ''}`), lost: r.total.lost });
    const marco = ['-c', 'user.name=Marco', '-c', 'user.email=marco@example.com'];

    /** Altrove qualcuno corregge quel commit aggiungendo un file, e lo invia: autore, data e titolo restano uguali, e da qui non passa. */
    function rewriteElsewhere(repo: TestRepo, old: string, by: { name: string; email: string }): string {
      repo.write('in-piu.txt', 'due ore di lavoro\n');
      repo.git('add', '-A');
      const tree = repo.git('write-tree').trim();
      repo.git('reset', '-q', '--hard');
      const [name, email, date, parent, subject] = repo.git('show', '-s', '--format=%an%n%ae%n%at%n%P%n%s', old).trim().split('\n') as [string, string, string, string, string];
      const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: `${date} +0000`, GIT_COMMITTER_NAME: by.name, GIT_COMMITTER_EMAIL: by.email };
      const again = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', subject], { cwd: repo.path, env, encoding: 'utf8' }).trim();
      repo.git('push', '-q', '--force', 'origin', `${again}:${REF}`);
      return again;
    }
    const COLLEAGUE = { name: 'Collega', email: 'c@example.com' };
    async function amendedByColleague() {
      const { repo } = await shared();
      const theirs = colleague(repo, 'feature/S3-4-d');
      repo.git('pull', '-q', '--ff-only');
      return { repo, theirs, again: rewriteElsewhere(repo, theirs, COLLEAGUE) };
    }

    it('un commit di un altro, già ricevuto e poi tolto, resta suo: prima sembrava la versione precedente dei propri', async () => {
      const { repo } = await shared();
      colleague(repo, 'feature/S3-4-d');
      repo.git('pull', '-q', '--ff-only');
      repo.git('reset', '-q', '--hard', 'HEAD~1');
      repo.commit('mio secondo');
      const found = await ask(repo);
      expect(found.integrated).toBe(true);
      expect(brief(found)).toEqual({ commits: ['del collega *'], lost: 1 });
    });

    it('i propri no, anche con l\'indirizzo scritto con altre maiuscole', async () => {
      const { repo } = await shared();
      repo.git('commit', '-q', '--amend', '-m', 'corretto');
      repo.git('config', 'user.email', 'PROVA@Example.com');
      expect(brief(await ask(repo))).toEqual({ commits: ['mio'], lost: 0 });
    });

    it('quello di un altro non si perde solo se qui c\'è esattamente lo stesso cambiamento', async () => {
      const { repo } = await shared();
      colleague(repo, 'feature/S3-4-d');
      repo.git('pull', '-q', '--ff-only');
      await new Promise((r) => setTimeout(r, 1100)); // la data del commit ha i secondi: nello stesso secondo gli hash resterebbero uguali
      repo.git('rebase', '-q', '--force-rebase', 'HEAD~2');
      expect(brief(await ask(repo))).toEqual({ commits: ['del collega', 'mio'], lost: 0 });
      // Con un altro titolo, o rifatto a proprio nome, il contenuto c'è tutto.
      repo.git('commit', '-q', '--amend', '--reset-author', '-m', 'titolo migliore');
      expect(brief(await ask(repo)).lost).toBe(0);
      // Ritoccato, anche con gli stessi autore, data e titolo: si chiede, e si dice di chi era.
      repo.git('reset', '-q', '--hard', 'origin/feature/S3-4-d');
      repo.write('ritocco.txt', 'r\n');
      repo.git('add', '-A');
      repo.git('commit', '-q', '--amend', '--no-edit');
      const found = await ask(repo);
      expect([brief(found), found.commits[0]!.lost]).toEqual([{ commits: ['del collega *'], lost: 1 }, { ...COLLEAGUE, why: 'author' }]);
    });

    it('se il collega corregge solo gli spazi, i permessi o un file binario, non è lo stesso cambiamento', async () => {
      const base64 = (repo: TestRepo, file: string, bytes: number[]) => writeFileSync(join(repo.path, file), Buffer.from(bytes));
      const changes: [string, (repo: TestRepo) => void, (repo: TestRepo) => void][] = [
        ['rientri', (r) => r.write('p.py', 'if x:\n  a()\n  b()\n'), (r) => r.write('p.py', 'if x:\n  a()\nb()\n')],
        ['spazi in fondo', (r) => r.write('p.py', 'a\n'), (r) => r.write('p.py', 'a \n')],
        ['a capo finale', (r) => r.write('p.py', 'a\n'), (r) => r.write('p.py', 'a')],
        ['binario', (r) => base64(r, 'i.bin', [1, 0, 2]), (r) => base64(r, 'i.bin', [1, 0, 3])],
        ['altra codifica', (r) => base64(r, 't.txt', [0x61, 0xe8, 10]), (r) => base64(r, 't.txt', [0x61, 0xe9, 10])],
        ['permessi', (r) => r.write('x.sh', 'a\n'), (r) => { r.git('update-index', '--add', '--chmod=+x', 'x.sh'); }],
      ];
      for (const [name, first, then] of changes) {
        const { repo } = await shared();
        const start = sha(repo);
        first(repo);
        repo.git('add', '-A');
        repo.git(...marco, 'commit', '-q', '-m', 'suo');
        const here = sha(repo);
        then(repo);
        if (name !== 'permessi') repo.git('add', '-A');
        repo.git(...marco, 'commit', '-q', '--amend', '--no-edit');
        repo.git('push', '-q', '--force');
        repo.git('reset', '-q', '--hard', here);
        repo.commit('mio M');
        const found = await ask(repo);
        expect([name, brief(found), found.total.unsent]).toEqual([name, { commits: ['suo *'], lost: 1 }, 2]);
        expect(start).not.toBe(here);
      }
    });

    it('dopo un pull annullato il lavoro nuovo del collega è passato da qui, ma si perde lo stesso', async () => {
      const undo: [string, (repo: TestRepo, head: string) => void][] = [
        ['merge', (repo) => { repo.git('pull', '-q', '--no-rebase', '--no-edit'); repo.git('reset', '-q', '--hard', 'ORIG_HEAD'); }],
        ['rebase', (repo, head) => { repo.git('pull', '-q', '--rebase'); repo.git('reset', '-q', '--hard', head); }],
        ['reset', (repo, head) => { repo.git('reset', '-q', '--hard', 'origin/feature/S3-4-d'); repo.git('reset', '-q', '--hard', head); }],
      ];
      for (const [name, go] of undo) {
        const { repo } = await amendedByColleague();
        const head = repo.commit('mio M');
        go(repo, head);
        const found = await ask(repo);
        expect([name, sha(repo) === head, found.integrated, brief(found)]).toEqual([name, true, true, { commits: ['del collega *'], lost: 1 }]);
      }
    });

    it('un proprio commit che un altro ha riscritto contiene il suo lavoro; uno mai passato da qui si conferma', async () => {
      const { repo, old } = await shared();
      rewriteElsewhere(repo, old, { name: 'Marco', email: 'marco@example.com' });
      repo.write('mio.txt', 'x\n');
      repo.git('add', '-A');
      repo.git('commit', '-q', '--amend', '--no-edit');
      const found = await ask(repo);
      expect([brief(found), found.commits[0]!.lost, found.integrated]).toEqual([{ commits: ['mio *'], lost: 1 }, { name: 'Marco', email: 'marco@example.com', why: 'committer' }, false]);
      rewriteElsewhere(repo, old, { name: 'Prova', email: 'prova@example.com' });
      expect((await ask(repo)).commits[0]!.lost).toEqual({ name: 'Prova', email: 'prova@example.com', why: 'unseen' });
    });

    it('un collega che corregge il proprio commit aggiungendo lavoro: la versione nuova non è mai passata da qui, e si perderebbe', async () => {
      const { repo, again } = await amendedByColleague();
      repo.commit('mio M');
      const found = await ask(repo);
      expect([brief(found), found.remoteSha, found.integrated]).toEqual([{ commits: ['del collega *'], lost: 1 }, again, false]);
      expect(found.commits[0]!.lost).toEqual({ ...COLLEAGUE, why: 'author' });
      expect(found.total).toEqual({ added: 2, replaced: 1, lost: 1, unsent: 2 });
      expect(found.you).toBe('prova@example.com');
    });

    it('da inviare è ciò che il remoto adesso non ha: anche un proprio commit che un altro ha tolto con un push forzato', async () => {
      const { repo, old } = await shared();
      const mine = repo.commit('mio lavoro di ieri');
      repo.git('push', '-q');
      repo.git('push', '-q', '--force', 'origin', `${old}:${REF}`);
      colleague(repo, 'feature/S3-4-d');
      repo.git('fetch', '-q');
      const found = await ask(repo);
      expect([found.total, found.added.map((c) => [c.sha, c.unsent])]).toEqual([{ added: 1, replaced: 1, lost: 1, unsent: 1 }, [[mine, true]]]);
      // La versione vecchia del commit di un collega: sul remoto non c'è più, e non lo si nasconde.
      expect((await ask((await amendedByColleague()).repo)).total).toEqual({ added: 1, replaced: 1, lost: 1, unsent: 1 });
    });

    it('se il remoto ha gli stessi cambiamenti con altri commit, qui non c\'è nulla che andrebbe perso', async () => {
      const { repo, old } = await shared();
      const env = { ...process.env, GIT_COMMITTER_NAME: 'Marco', GIT_COMMITTER_EMAIL: 'marco@example.com' };
      const again = execFileSync('git', ['commit-tree', `${old}^{tree}`, '-p', `${old}~1`, '-m', 'messaggio più chiaro'], { cwd: repo.path, env, encoding: 'utf8' }).trim();
      repo.git('push', '-q', '--force', 'origin', `${again}:${REF}`);
      const found = await ask(repo);
      expect([found.total, found.added[0]!.unsent, found.integrated, found.previous]).toEqual([{ added: 1, replaced: 1, lost: 0, unsent: 0 }, undefined, false, true]);
    });

    it('"la versione precedente degli stessi commit" solo se lo è davvero', async () => {
      const { repo } = await shared();
      repo.write('mio.txt', 'x\n');
      repo.git('add', '-A');
      repo.git('commit', '-q', '--amend', '--no-edit');
      expect((await ask(repo)).previous).toBe(true);
      repo.git('commit', '-q', '--amend', '-m', 'tutt\'altro');
      expect(await ask(repo)).toMatchObject({ previous: false, total: { lost: 0 } });
    });

    it('si guarda ogni commit del remoto, non solo l\'ultimo: basta che il branch li abbia avuti, anche senza essersi fermato lì', async () => {
      const { repo } = await shared();
      const first = colleague(repo, 'feature/S3-4-d');
      const second = colleague(repo, 'feature/S3-4-d');
      repo.git('pull', '-q', '--ff-only');
      repo.commit('sopra');
      repo.git('push', '-q', 'origin', `+${first}:${REF}`);
      repo.git('reset', '-q', '--hard', 'HEAD~3');
      repo.commit('mio nuovo');
      expect((await ask(repo)).integrated).toBe(true);
      const third = colleague(repo, 'feature/S3-4-d');
      repo.git('fetch', '-q');
      const found = await ask(repo);
      expect([found.integrated, found.remoteSha, found.commits.map((c) => c.sha)]).toEqual([false, third, [third, first]]);
      expect(second).not.toBe(first);
    });

    it('un commit di qui ne riprende uno solo: se il remoto ha due volte lo stesso cambiamento e qui ne resta uno, si chiede', async () => {
      const { repo } = await shared();
      const turn = (text: string) => { repo.write('interruttore.txt', text); repo.git('add', '-A'); repo.git(...marco, 'commit', '-q', '-m', text.trim()); return sha(repo); };
      const on = turn('acceso\n');
      repo.git(...marco, 'revert', '--no-edit', on);
      turn('acceso\n');
      repo.git('push', '-q');
      repo.git('reset', '-q', '--hard', 'HEAD~3');
      repo.commit('in mezzo');
      repo.git('cherry-pick', on);
      expect((await ask(repo)).total).toMatchObject({ replaced: 3, lost: 2 });
    });

    it('un push normale rifiutato propone quello forzato solo se non si perde il lavoro di nessuno', async () => {
      const refused = async (repo: TestRepo) => {
        const end = await result(repo, { op: 'push', ref: REF, sha: sha(repo) });
        expect(end).toMatchObject({ ok: false, code: 'rejected' });
        return end.message;
      };
      const mine = await shared();
      mine.repo.write('mio.txt', 'x\n');
      mine.repo.git('add', '-A');
      mine.repo.git('commit', '-q', '--amend', '--no-edit');
      expect(await refused(mine.repo)).toContain('versione precedente degli stessi commit: un push forzato la sostituisce');
      mine.repo.git('commit', '-q', '--amend', '-m', 'tutt\'altro');
      expect(await refused(mine.repo)).toContain('solo commit che hai già riscritto o tolto qui: un push forzato li sostituisce');
      const { repo } = await amendedByColleague();
      repo.commit('mio M');
      expect(await refused(repo)).toContain('contiene commit che qui mancano');
      // Ricevuto e poi tolto: è passato da qui, ma è di un altro.
      const dropped = await shared();
      colleague(dropped.repo, 'feature/S3-4-d');
      dropped.repo.git('pull', '-q', '--ff-only');
      dropped.repo.git('reset', '-q', '--hard', 'HEAD~1');
      dropped.repo.commit('mio secondo');
      expect(await refused(dropped.repo)).toContain('contiene commit che qui mancano');
      // Un commit che qui non è nemmeno arrivato.
      const unknown = await shared();
      colleague(unknown.repo, 'feature/S3-4-d');
      unknown.repo.commit('mio');
      expect(await refused(unknown.repo)).toContain('contiene commit che qui mancano');
    });

    it('senza un\'identità configurata sono tutti di altri; e si contano anche oltre i 100 elencati', async () => {
      const { repo } = await shared();
      let tip = sha(repo);
      for (let i = 0; i < 103; i++) tip = repo.git(...marco, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', `c${i}`).trim();
      repo.git('push', '-q', 'origin', `${tip}:${REF}`);
      const many = await ask(repo);
      expect([many.commits.length, many.total]).toEqual([100, { added: 0, replaced: 103, lost: 103, unsent: 0 }]);
      repo.git('push', '-q', '--force', 'origin', `${sha(repo)}:${REF}`);
      repo.write('altro.txt', 'x\n');
      repo.git('add', '-A');
      repo.git('commit', '-q', '--amend', '-m', 'corretto');
      repo.git('config', '--unset', 'user.name');
      repo.git('config', '--unset', 'user.email');
      repo.git('config', 'user.useConfigOnly', 'true');
      expect(brief(await ask(repo))).toEqual({ commits: ['mio *'], lost: 1 });
    });
  });

  it('elenca al massimo 100 commit', async () => {
    const { repo } = await shared();
    let tip = sha(repo);
    for (let i = 0; i < 105; i++) tip = repo.git('commit-tree', `${tip}^{tree}`, '-p', tip, '-m', `c${i}`).trim();
    repo.git('push', '-q', 'origin', `${tip}:refs/heads/feature/S3-4-d`);
    const found = await readReplaced(repo.path, 'refs/heads/feature/S3-4-d');
    expect(found.remoteSha).toBe(tip);
    expect(found.commits).toHaveLength(100);
    expect(found.total).toEqual({ added: 0, replaced: 105, lost: 105, unsent: 0 });
    expect(found.integrated).toBe(false);
  });

  describe('dove andrebbe un push, e che cosa dirne prima', () => {
    const REF = 'refs/heads/lavoro';
    const read = async (repo: TestRepo, ref = REF) => (await client.get(`/api/replaced?ws=w1&repo=${await repoId(repo.path)}&ref=${ref}`)).body as Replaced;
    async function work() {
      const repo = await withDevelop();
      repo.git('switch', '-q', '-c', 'lavoro');
      repo.commit('uno');
      return repo;
    }

    /** Un collega usa già quel nome sul remoto, con un lavoro suo. */
    function inUse(repo: TestRepo): string {
      repo.git('push', '-q', 'origin', `develop:${REF}`);
      const theirs = colleague(repo, 'lavoro');
      repo.git('fetch', '-q');
      return theirs;
    }

    it('mai inviato: il push crea il branch, e partono i commit che il remoto non ha affatto', async () => {
      const repo = await work();
      expect(await read(repo)).toMatchObject({
        remoteSha: null, destination: 'origin/lavoro', warning: 'Mai inviato: il push crea origin/lavoro',
        added: [{ subject: 'uno' }], commits: [], total: { added: 1, replaced: 0, lost: 0, unsent: 1 },
      });
    });

    it('non segue nulla ma sul remoto quel nome c\'è già: lo si dice, con quanti commit qui mancano', async () => {
      const repo = await work();
      const theirs = inUse(repo);
      expect(await read(repo)).toMatchObject({
        remoteSha: theirs, destination: 'origin/lavoro', warning: 'Non segue un branch remoto: il push va su origin/lavoro, che esiste già',
        added: [{ subject: 'uno' }], total: { added: 1, replaced: 1 },
      });
    });

    it('un altro nome, un branch protetto, uno eliminato, uno nato da origin/develop; e quando non c\'è nulla da dire', async () => {
      const said = async (change: (repo: TestRepo) => void) => { const repo = await work(); change(repo); const { destination, warning } = await read(repo); return [destination, warning]; };
      const sent = (repo: TestRepo) => repo.git('push', '-q', '-u', 'origin', 'lavoro');
      expect(await said((r) => { sent(r); r.commit('due'); })).toEqual(['origin/lavoro', null]);
      expect(await said((r) => { r.git('push', '-q', '-u', 'origin', 'lavoro:altro'); r.commit('due'); })).toEqual(['origin/altro', 'Il push va su origin/altro, che ha un nome diverso']);
      expect(await said((r) => { sent(r); r.git('push', '-q', 'origin', '--delete', 'lavoro'); })).toEqual(['origin/lavoro', 'origin/lavoro è stato eliminato dal remoto: il push lo ricrea']);
      expect(await said((r) => r.git('branch', '-q', '-u', 'origin/develop'))).toEqual(['origin/lavoro', 'Mai inviato: il push crea origin/lavoro']);
      const repo = await withDevelop();
      repo.commit('diretto');
      expect(await read(repo, 'refs/heads/develop')).toMatchObject({ destination: 'origin/develop', warning: 'Push diretto su develop', total: { added: 1, replaced: 0 } });
    });

    it('se intanto qualcuno ha creato quel branch il push non parte: chi ha letto "il push crea" non voleva questo', async () => {
      const repo = await work();
      const { destination, warning } = await read(repo);
      const theirs = inUse(repo);
      const op = { op: 'push', ref: REF, sha: sha(repo), destination };
      expect(await result(repo, { ...op, warning })).toMatchObject({ ok: false, code: 'stale', message: expect.stringMatching(/esiste già.*[Nn]ulla è stato inviato/) });
      expect(repo.git('ls-remote', 'origin', REF).split('\t')[0]).toBe(theirs);
      expect(await result(repo, { ...op, warning: null })).toMatchObject({ ok: false, code: 'stale' });
      expect((await client.post('/api/run', { ws: 'w1', repo: await repoId(repo.path), operation: { ...op, warning: 3 } })).status).toBe(400);
    });
  });

  describe('il pull riceve da dove si è visto', () => {
    it('con il branch e il branch remoto mostrati funziona; se uno dei due è cambiato non fa nulla', async () => {
      const repo = await withDevelop();
      const there = colleague(repo, 'develop');
      repo.git('branch', 'altro');
      const before = sha(repo);
      const seen = { op: 'pull', ref: 'refs/heads/develop', destination: 'origin/develop' };
      for (const [over, text] of [[{ ref: 'refs/heads/altro' }, /branch attivo/], [{ destination: 'origin/altro' }, /origin\/develop/]] as const) {
        expect(await result(repo, { ...seen, ...over })).toMatchObject({ ok: false, code: 'stale', message: expect.stringMatching(text) });
        expect(sha(repo)).toBe(before);
      }
      expect(await result(repo, seen)).toMatchObject({ ok: true });
      expect(sha(repo)).toBe(there);
    });
  });

  it('con un riferimento non valido risponde 400', async () => {
    const { repo } = await shared();
    const id = await repoId(repo.path);
    for (const ref of ['refs/heads/develop:x', '--all', 'refs/remotes/origin/develop', 'refs/heads/assente', '']) {
      expect((await client.get(`/api/replaced?ws=w1&repo=${id}&ref=${encodeURIComponent(ref)}`)).status, ref).toBe(400);
    }
  });
});

describe('creare e cambiare branch', () => {
  it('createBranch parte da refs/remotes/origin/develop, ci si sposta e non segue develop', async () => {
    const repo = await withDevelop();
    const start = colleague(repo, 'develop');
    repo.git('fetch', '-q');
    for (const setting of ['always', 'inherit']) {
      repo.git('config', 'branch.autoSetupMerge', setting);
      expect(await result(repo, { op: 'createBranch', name: `feature/S3-5-${setting}`, from: 'refs/remotes/origin/develop' })).toMatchObject({ ok: true });
      expect(current(repo)).toBe(`refs/heads/feature/S3-5-${setting}`);
      expect(sha(repo)).toBe(start);
      expect(upstreamOf(repo, `feature/S3-5-${setting}`)).toBe('');
    }
  });

  it('createBranch accetta un commit, non altre espressioni', async () => {
    const repo = await fresh();
    const first = sha(repo);
    repo.commit('dopo');
    for (const from of ['HEAD', 'HEAD~1', 'main', first.slice(0, 10), '--detach', 'refs/heads/assente', 'f'.repeat(40)]) {
      expect(await result(repo, { op: 'createBranch', name: 'x', from }), from).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(await result(repo, { op: 'createBranch', name: 'x', from: first })).toMatchObject({ ok: true });
    expect(sha(repo)).toBe(first);
  });

  it('createBranch con nome non valido o già esistente dà "invalid"', async () => {
    const repo = await fresh();
    repo.git('branch', 'cartella');
    repo.git('branch', 'gruppo/uno');
    repo.git('switch', '-q', '-c', 'altro');
    const before = snapshot(repo);
    for (const name of ['main', 'con spazio', '-f', '--orphan', 'a..b', 'x.lock', '@{-1}', 'HEAD', 'finale/', 'a:b', 'cartella/sotto', 'gruppo']) {
      expect(await result(repo, { op: 'createBranch', name, from: 'refs/heads/main' }), name).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(snapshot(repo)).toEqual(before);
  });

  it('un nome che differisce solo per le maiuscole da un branch esistente dà "invalid"', async () => {
    const repo = await fresh();
    repo.git('branch', 'feature/Uno');
    repo.git('update-ref', 'refs/remotes/origin/FEATURE/uno', 'HEAD');
    const before = snapshot(repo);
    for (const [op, existing] of [
      [{ op: 'createBranch', name: 'MAIN', from: 'refs/heads/main' }, 'main'],
      [{ op: 'createBranch', name: 'Feature/uno', from: 'refs/heads/main' }, 'feature/Uno'],
      [{ op: 'switch', ref: 'refs/remotes/origin/FEATURE/uno' }, 'feature/Uno'],
    ] as const) {
      const end = await result(repo, op);
      expect(end, JSON.stringify(op)).toMatchObject({ ok: false, code: 'invalid' });
      expect(end.message).toContain(`"${existing}"`);
      expect(end.message).not.toMatch(/creato/);
      expect(snapshot(repo)).toEqual(before);
    }
  });

  it('un nome con una cartella che differisce solo per le maiuscole da quella di un branch esistente dà "invalid"', async () => {
    const repo = await fresh();
    repo.git('branch', 'feature/Uno');
    repo.git('branch', 'gruppo/sotto/due');
    repo.git('update-ref', 'refs/remotes/origin/FEATURE/tre', 'HEAD');
    const before = snapshot(repo);
    for (const [op, existing] of [
      [{ op: 'createBranch', name: 'FEATURE/dos', from: 'refs/heads/main' }, 'feature/Uno'],
      [{ op: 'switch', ref: 'refs/remotes/origin/FEATURE/tre' }, 'feature/Uno'],
      [{ op: 'createBranch', name: 'gruppo/Sotto/altro/x', from: 'refs/heads/main' }, 'gruppo/sotto/due'],
      [{ op: 'createBranch', name: 'Main/x', from: 'refs/heads/main' }, 'main'],
      [{ op: 'createBranch', name: 'Gruppo', from: 'refs/heads/main' }, 'gruppo/sotto/due'],
    ] as const) {
      const end = await result(repo, op);
      expect(end, JSON.stringify(op)).toMatchObject({ ok: false, code: 'invalid' });
      expect(end.message).toContain(`"${existing}"`);
      expect(snapshot(repo)).toEqual(before);
    }
    // Le maiuscole contano solo dove la cartella è la stessa.
    for (const name of ['feature/UNO-bis', 'gruppo/Feature', 'gruppo/sotto/Due-2']) {
      expect(await result(repo, { op: 'createBranch', name, from: 'refs/heads/main' }), name).toMatchObject({ ok: true });
      expect(await push(repo, name), name).toMatchObject({ ok: true });
    }
  });

  it.skipIf(IS_WINDOWS)('non dice che il branch corrente non è cambiato se HEAD si è spostato', async () => {
    const repo = await fresh();
    repo.git('branch', 'altrove');
    hook(repo, 'post-checkout', 'git symbolic-ref HEAD refs/heads/altrove; exit 1');
    const end = await result(repo, { op: 'createBranch', name: 'nuovo', from: 'refs/heads/main' });
    expect(current(repo)).toBe('refs/heads/altrove');
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).not.toMatch(/non è cambiato/);
    expect(end.message).toMatch(/"nuovo" è stato creato/);
  });

  it.skipIf(IS_WINDOWS)('non dice di aver creato un branch che non c\'è', async () => {
    const repo = await fresh();
    hook(repo, 'post-checkout', 'git update-ref -d refs/heads/sparito');
    const end = await result(repo, { op: 'createBranch', name: 'sparito', from: 'refs/heads/main' });
    expect(repo.git('for-each-ref', 'refs/heads/sparito')).toBe('');
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).not.toMatch(/creato/i);
  });

  it('il nome del branch corrente senza commit è già in uso; passare a quello remoto invece si può', async () => {
    const full = await fresh();
    const repo = await fresh({ empty: true });
    repo.git('remote', 'add', 'origin', full.remote!);
    repo.git('fetch', '-q');
    repo.git('config', 'branch.main.remote', 'origin');
    repo.git('config', 'branch.main.merge', 'refs/heads/altro');
    const config = () => readFileSync(join(repo.path, '.git', 'config'), 'utf8');
    const before = config();
    for (const name of ['main', 'Main']) {
      const end = await result(repo, { op: 'createBranch', name, from: 'refs/remotes/origin/main' });
      expect(end, name).toMatchObject({ ok: false, code: 'invalid' });
      expect(end.message).toContain('"main"');
      expect(config()).toBe(before);
    }
    expect(await result(repo, { op: 'switch', ref: 'refs/remotes/origin/main' })).toMatchObject({ ok: true });
    expect(upstreamOf(repo, 'main')).toBe('refs/remotes/origin/main');
    expect(sha(repo)).toBe(sha(full));
  });

  it('switch su un branch solo remoto crea quello locale che lo segue', async () => {
    const repo = await fresh();
    repo.git('push', '-q', 'origin', 'main:refs/heads/feature/S3-6-e');
    repo.git('fetch', '-q');
    const op = { op: 'switch', ref: 'refs/remotes/origin/feature/S3-6-e' };
    expect(await result(repo, op)).toMatchObject({ ok: true });
    expect(current(repo)).toBe('refs/heads/feature/S3-6-e');
    expect(upstreamOf(repo, 'feature/S3-6-e')).toBe('refs/remotes/origin/feature/S3-6-e');
    repo.git('switch', '-q', 'main');
    expect(await result(repo, op)).toMatchObject({ ok: true }); // ora quello locale esiste e lo segue già
    expect(current(repo)).toBe('refs/heads/feature/S3-6-e');
    repo.git('switch', '-q', 'main');
    repo.git('branch', '-q', '--unset-upstream', 'feature/S3-6-e');
    expect(await result(repo, op)).toMatchObject({ ok: false, code: 'invalid' });
    expect(current(repo)).toBe('refs/heads/main');
  });

  it('switch passa a un branch locale anche se un tag ha lo stesso nome', async () => {
    const repo = await fresh();
    repo.git('branch', 'doppio');
    repo.commit('dopo');
    repo.git('tag', 'doppio');
    expect(await result(repo, { op: 'switch', ref: 'refs/heads/doppio' })).toMatchObject({ ok: true });
    expect(current(repo)).toBe('refs/heads/doppio');
    for (const ref of ['doppio', 'refs/tags/doppio', '-', '--detach', 'refs/heads/assente', 'refs/remotes/origin/assente', 'HEAD']) {
      expect(await result(repo, { op: 'switch', ref }), ref).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(current(repo)).toBe('refs/heads/doppio');
  });

  it('switch porta con sé modifiche compatibili; altrimenti dà "dirty" ed elenca i file', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'altro');
    repo.commit('altro', { 'README.md': 'altro\n', 'nuovo con spazi.txt': 'n\n' });
    repo.git('switch', '-q', 'main');
    repo.write('libero.txt', 'non tracciato\n');
    expect(await result(repo, { op: 'switch', ref: 'refs/heads/altro' })).toMatchObject({ ok: true });
    expect(readFileSync(join(repo.path, 'libero.txt'), 'utf8')).toBe('non tracciato\n');
    repo.git('switch', '-q', 'main');
    repo.write('README.md', 'in corso\n');
    repo.write('nuovo con spazi.txt', 'mio\n');
    const before = snapshot(repo);
    for (const op of [{ op: 'switch', ref: 'refs/heads/altro' }, { op: 'createBranch', name: 'terzo', from: 'refs/heads/altro' }]) {
      const end = await result(repo, op);
      expect(end).toMatchObject({ ok: false, code: 'dirty' });
      expect(end.message).toContain('README.md');
      expect(end.message).toContain('nuovo con spazi.txt');
      expect(snapshot(repo)).toEqual(before);
    }
  });

  it('switch e createBranch non sovrascrivono i file ignorati', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'vecchio');
    repo.commit('una volta tracciati', { '.env': 'pubblico\n', cache: 'file\n' });
    repo.git('push', '-q', 'origin', 'vecchio:solo-remoto');
    repo.git('fetch', '-q');
    repo.git('switch', '-q', 'main');
    repo.commit('ignora', { '.gitignore': '.env\ncache/\n' });
    repo.write('.env', 'PASSWORD\n');
    repo.write('cache/dato.bin', 'prezioso\n');
    const before = snapshot(repo);
    for (const op of [{ op: 'switch', ref: 'refs/heads/vecchio' }, { op: 'switch', ref: 'refs/remotes/origin/solo-remoto' }, { op: 'createBranch', name: 'nuovo', from: 'refs/heads/vecchio' }]) {
      const end = await result(repo, op);
      expect(end, JSON.stringify(op)).toMatchObject({ ok: false, code: 'dirty' });
      expect(end.message).toContain('.env');
      expect(end.message).toContain('cache');
      expect(snapshot(repo)).toEqual(before);
    }
  });

  /** Un branch tolto senza git branch -d lascia la propria configurazione. */
  function leftover(repo: TestRepo, name: string): void {
    repo.git('branch', name);
    for (const [key, value] of [['remote', 'origin'], ['merge', 'refs/heads/del-collega'], ['pushRemote', 'fork'], ['mergeOptions', '-s ours'], ['rebase', 'true']] as const) {
      repo.git('config', `branch.${name}.${key}`, value);
    }
    repo.git('update-ref', '-d', `refs/heads/${name}`);
  }
  const branchConfig = (repo: TestRepo, name: string) => {
    try { return repo.git('config', '--get-regexp', `^branch\\.${name}\\.`).trim().split('\n'); } catch { return []; }
  };

  it('la configurazione rimasta da un branch eliminato non passa a quello nuovo', async () => {
    const repo = await fresh();
    addRemote(repo, 'fork');
    repo.git('push', '-q', 'origin', 'main:del-collega', 'main:remoto');
    repo.git('fetch', '-q', 'origin');
    leftover(repo, 'nuovo');
    expect(await result(repo, { op: 'createBranch', name: 'nuovo', from: 'refs/heads/main' })).toMatchObject({ ok: true });
    // rebase e mergeOptions sono preferenze: non decidono dove va il branch, e non si toccano.
    expect(branchConfig(repo, 'nuovo')).toEqual(['branch.nuovo.mergeoptions -s ours', 'branch.nuovo.rebase true']);
    const before = refsOf(repo.remote!);
    const mine = repo.commit('mio');
    expect(await push(repo, 'nuovo')).toMatchObject({ ok: true });
    expect(refsOf(repo.remote!)).toEqual({ ...before, 'refs/heads/nuovo': mine });

    leftover(repo, 'remoto');
    expect(await result(repo, { op: 'switch', ref: 'refs/remotes/origin/remoto' })).toMatchObject({ ok: true });
    expect(branchConfig(repo, 'remoto').sort()).toEqual([
      'branch.remoto.merge refs/heads/remoto', 'branch.remoto.mergeoptions -s ours', 'branch.remoto.rebase true', 'branch.remoto.remote origin',
    ]);
  });

  /** Esegue work con alcune righe in più nella configurazione globale (quella isolata delle prove). */
  async function withGlobal(text: string, work: (file: string) => Promise<void>): Promise<void> {
    const file = process.env.GIT_CONFIG_GLOBAL!;
    const saved = readFileSync(file, 'utf8');
    writeFileSync(file, `${saved}\n${text}\n`);
    try { await work(file); } finally { writeFileSync(file, saved); }
  }

  it.each(['remote = origin', 'merge = refs/heads/main', 'pushRemote = origin'])('se "%s" viene dalla configurazione globale il branch non si crea, e si dice da quale file', async (line) => {
    const repo = await fresh();
    await withGlobal(`[branch "altrove"]\n\t${line}`, async (file) => {
      const before = snapshot(repo);
      const end = await result(repo, { op: 'createBranch', name: 'altrove', from: 'refs/heads/main' });
      expect(end).toMatchObject({ ok: false, code: 'invalid' });
      expect(end.message).toContain(`branch.altrove.${line.split(' ')[0]}`);
      expect(end.message).toContain(file);
      expect(snapshot(repo)).toEqual(before);
    });
  });

  it.each(['rebase = true', 'mergeOptions = --no-ff'])('la preferenza globale "%s" non impedisce di creare il branch', async (line) => {
    const repo = await fresh();
    repo.git('push', '-q', 'origin', 'main:release');
    repo.git('fetch', '-q');
    await withGlobal(`[branch "release"]\n\t${line}\n[branch "nuovo"]\n\t${line}`, async (file) => {
      const before = readFileSync(file, 'utf8');
      expect(await result(repo, { op: 'switch', ref: 'refs/remotes/origin/release' })).toMatchObject({ ok: true });
      expect(upstreamOf(repo, 'release')).toBe('refs/remotes/origin/release');
      expect(await result(repo, { op: 'createBranch', name: 'nuovo', from: 'refs/heads/main' })).toMatchObject({ ok: true });
      expect(upstreamOf(repo, 'nuovo')).toBe('');
      expect(readFileSync(file, 'utf8')).toBe(before);
    });
  });

  it.each(['HEAD.lock', 'refs/heads/main.lock'])('con %s presente dice che alcuni file potrebbero essere già cambiati', async (lock) => {
    const repo = await fresh();
    const pulling = lock !== 'HEAD.lock';
    if (pulling) colleague(repo, 'main', { 'README.md': 'nuovo\n' });
    else {
      repo.git('switch', '-q', '-c', 'altro');
      repo.commit('altro', { 'README.md': 'nuovo\n' });
      repo.git('switch', '-q', 'main');
    }
    const head = sha(repo);
    writeFileSync(join(repo.path, '.git', lock), '');
    const end = await result(repo, pulling ? { op: 'pull' } : { op: 'switch', ref: 'refs/heads/altro' });
    expect(readFileSync(join(repo.path, 'README.md'), 'utf8')).toBe('nuovo\n');
    expect(sha(repo)).toBe(head);
    expect(end).toMatchObject({ ok: false, code: 'locked' });
    expect(end.message).toMatch(/alcuni file potrebbero/);
  });

  it('se il nuovo branch nasce ma non ci si può spostare, lo si dice', async () => {
    const repo = await fresh();
    writeFileSync(join(repo.path, '.git', 'HEAD.lock'), '');
    const end = await result(repo, { op: 'createBranch', name: 'a-meta', from: 'refs/heads/main' });
    expect(end).toMatchObject({ ok: false, code: 'locked' });
    expect(repo.git('branch', '--list', 'a-meta').trim()).toBe('a-meta');
    expect(end.message).toMatch(/"a-meta" è stato creato/);
  });

  it('switch su un branch aperto in un altro worktree dà "invalid" con il percorso', async () => {
    const repo = await fresh();
    const other = join(dirname(repo.path), 'altro worktree');
    repo.git('worktree', 'add', '-q', '-b', 'occupato', other);
    const end = await result(repo, { op: 'switch', ref: 'refs/heads/occupato' });
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toContain('altro worktree');
    expect(current(repo)).toBe('refs/heads/main');
  });

  it('switch e createBranch durante un merge danno "invalid"', async () => {
    const repo = await fresh();
    repo.git('switch', '-q', '-c', 'altro');
    repo.commit('a');
    repo.git('switch', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'altro');
    const before = snapshot(repo);
    expect(await result(repo, { op: 'switch', ref: 'refs/heads/altro' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await result(repo, { op: 'createBranch', name: 'n', from: 'refs/heads/main' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(snapshot(repo)).toEqual(before);
  });

  it.skipIf(IS_WINDOWS)('un hook post-checkout che fallisce dopo il cambio non lo fa risultare fallito', async () => {
    const repo = await fresh();
    repo.git('branch', 'altro');
    hook(repo, 'post-checkout', 'printf "error: Your local changes to the following files would be overwritten by checkout:\\n\\tfinto.txt\\n" >&2; exit 1');
    for (const op of [{ op: 'switch', ref: 'refs/heads/altro' }, { op: 'createBranch', name: 'nuovo', from: 'refs/heads/main' }]) {
      const end = await result(repo, op);
      expect(end).toMatchObject({ ok: true });
      expect(end.message).toMatch(/hook/);
    }
    expect(current(repo)).toBe('refs/heads/nuovo');
  });

  it('con l\'index bloccato da un altro processo dà "locked"', async () => {
    const repo = await fresh();
    repo.git('branch', 'altro');
    writeFileSync(join(repo.path, '.git', 'index.lock'), '');
    const end = await result(repo, { op: 'switch', ref: 'refs/heads/altro' });
    expect(end).toMatchObject({ ok: false, code: 'locked' });
    expect(end.message).not.toMatch(/potrebbero/);
    expect(current(repo)).toBe('refs/heads/main');
  });
});

describe('strumento di merge esterno', () => {
  async function conflicted(): Promise<TestRepo> {
    const repo = await fresh();
    repo.commit('base', { 'c.txt': 'base\n' });
    repo.git('switch', '-q', '-c', 'altro');
    repo.commit('altro', { 'c.txt': 'altro\n' });
    repo.git('switch', '-q', 'main');
    repo.commit('mio', { 'c.txt': 'mio\n' });
    try { repo.git('merge', '-q', 'altro'); } catch { /* il conflitto è voluto */ }
    return repo;
  }

  function tool(repo: TestRepo, body: string): void {
    const path = join(repo.path, '.git', 'strumento');
    script(path, body);
    repo.git('config', 'merge.tool', 'prova');
    repo.git('config', 'mergetool.prova.cmd', `'${path}' "$MERGED"`);
    repo.git('config', 'mergetool.prova.trustExitCode', 'true');
    repo.git('config', 'mergetool.keepBackup', 'false');
  }

  it.skipIf(IS_WINDOWS)('mergetool avvia lo strumento configurato nel repository e, finché è aperto, non blocca le altre operazioni', async () => {
    const repo = await conflicted();
    const open = join(repo.path, '.git', 'aperto');
    tool(repo, `echo avviato >&2\n${waitFor(open)}\necho risolto > "$1"`);
    let meanwhile: Promise<End> | null = null;
    const end = last(await run(repo, { op: 'mergetool' }, (line) => {
      if (line.type === 'output' && line.text.includes('avviato') && !meanwhile) {
        meanwhile = result(repo, { op: 'fetch' });
        void meanwhile.then(() => writeFileSync(open, ''));
      }
    }));
    expect(await meanwhile).toMatchObject({ ok: true });
    expect(end).toMatchObject({ ok: true });
    expect(readFileSync(join(repo.path, 'c.txt'), 'utf8')).toBe('risolto\n');
    expect(repo.git('ls-files', '-u')).toBe('');
  }, 15_000);

  it.skipIf(IS_WINDOWS)('mergetool si può annullare; il conflitto resta', async () => {
    const repo = await conflicted();
    tool(repo, 'echo avviato >&2; sleep 30');
    let job = '';
    const end = last(await run(repo, { op: 'mergetool' }, (line) => {
      if (line.type === 'start') job = line.job;
      if (line.type === 'output' && line.text.includes('avviato')) void client.post('/api/cancel', { job });
    }));
    expect(end).toMatchObject({ ok: false, code: 'cancelled' });
    expect(repo.git('ls-files', '-u')).not.toBe('');
  });

  it.skipIf(IS_WINDOWS)('con il solo merge.guitool mergetool usa quello strumento', async () => {
    const repo = await conflicted();
    tool(repo, 'echo risolto > "$1"');
    repo.git('config', '--unset', 'merge.tool');
    repo.git('config', 'merge.guitool', 'prova');
    expect(await result(repo, { op: 'mergetool' })).toMatchObject({ ok: true });
    expect(readFileSync(join(repo.path, 'c.txt'), 'utf8')).toBe('risolto\n');
    expect(repo.git('status', '--porcelain', '--untracked-files=all')).not.toContain('??');
  });

  it('mergetool senza conflitti, o senza uno strumento configurato, dà "invalid"', async () => {
    expect(await result(await fresh(), { op: 'mergetool' })).toMatchObject({ ok: false, code: 'invalid' });
    const end = await result(await conflicted(), { op: 'mergetool' });
    expect(end).toMatchObject({ ok: false, code: 'invalid' });
    expect(end.message).toMatch(/merge\.tool/);
  });

  it.skipIf(IS_WINDOWS)('uno strumento chiuso senza risolvere dà "failed" e dice quali file restano', async () => {
    const repo = await conflicted();
    tool(repo, 'exit 1');
    const end = await result(repo, { op: 'mergetool' });
    expect(end).toMatchObject({ ok: false, code: 'failed' });
    expect(end.message).toContain('c.txt');
  });
});
