import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GroupResult, GroupRow, GroupTarget, JobInfo, RepoStatus, Workspace } from '../shared/api';
import { queueState } from '../server/git/queue';
import { limits } from '../server/git/sync';
import { startServer } from '../server/http/server';
import { outputTail } from '../server/workspace/group';
import { repoId } from '../server/workspace/discover';
import { configDir, saveWorkspaces } from '../server/workspace/config';
import { api, type Api } from './api';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

const IS_WINDOWS = process.platform === 'win32';
vi.setConfig({ testTimeout: 30_000 });

type Running = Awaited<ReturnType<typeof startServer>>;

let base: string;
let web: string;
let server: Running;
let client: Api;
const open: Running[] = [];

beforeAll(async () => {
  await makeRepo(); // prepara l'ambiente isolato
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-group-')));
  web = join(base, 'web');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html>');
  server = await start();
  client = await api(server);
});

const { silentMs } = limits;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); limits.silentMs = silentMs; });

afterAll(async () => {
  await Promise.all(open.map((s) => s.close()));
  rmSync(base, { recursive: true, force: true });
  cleanupFixtures();
});

async function start(): Promise<Running> {
  const running = await startServer({ port: 0, webDir: web });
  open.push(running);
  return running;
}

const until = async (check: () => boolean, ms = 10_000) => {
  const end = performance.now() + ms; // Date può essere simulato
  while (!check()) {
    if (performance.now() > end) throw new Error('condizione non raggiunta in tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
};

function workspace(repos: TestRepo[], over: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: repos.map((r) => r.path), order: repos.map((r) => r.path), favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

async function publish(...list: Workspace[]): Promise<void> {
  expect((await client.put('/api/workspaces', list)).status).toBe(200);
}
const use = (repos: TestRepo[], over: Partial<Workspace> = {}) => publish(workspace(repos, over));

const develop = () => makeRepo({ remote: true, branch: 'develop' });
const sha = (repo: TestRepo, ref = 'HEAD') => repo.git('rev-parse', ref).trim();
const refsOf = (dir: string): Record<string, string> =>
  Object.fromEntries(execFileSync('git', ['--git-dir', dir, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' })
    .split('\n').filter(Boolean).map((l) => l.split(' ') as [string, string]));

function script(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
const hook = (repo: TestRepo, name: string, body: string) => script(join(repo.path, '.git', 'hooks', name), body);
const count = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);

/** Conta i fetch che raggiungono davvero il remoto. */
function spyFetch(repo: TestRepo, extra = ':'): string {
  const note = join(repo.path, '.git', 'fetch-eseguiti');
  repo.git('config', 'remote.origin.uploadpack', script(join(repo.path, '.git', 'upload-spia'), `echo x >> '${note}'\n${extra}\nexec git-upload-pack "$@"`));
  return note;
}

/** Branch locale con un commit, partito da develop. */
function branch(repo: TestRepo, name: string, opts: { push?: boolean; more?: number; from?: string } = {}): string {
  repo.git('switch', '-q', '-c', name, '--no-track', opts.from ?? 'origin/develop');
  let tip = repo.commit(`lavoro ${name}`);
  if (opts.push) repo.git('push', '-q', '-u', 'origin', name);
  for (let i = 0; i < (opts.more ?? 0); i++) tip = repo.commit(`altro ${name} ${i}`);
  return tip;
}

let clones = 0;
/** Un collega invia un commit allo stesso remoto. */
function colleague(repo: TestRepo, name: string): string {
  const dir = join(base, `collega-${++clones}`);
  execFileSync('git', ['clone', '-q', '--branch', name, repo.remote!, dir], { stdio: 'ignore' });
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Collega', '-c', 'user.email=c@example.com', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('commit', '-q', '--allow-empty', '-m', `del collega ${clones}`);
  g('push', '-q', 'origin', `HEAD:refs/heads/${name}`);
  return g('rev-parse', 'HEAD').trim();
}

const heads = (name: string) => `refs/heads/${name}`;
/** Con ref e commit è ciò che manda chi ha visto una riga senza avvisi, diretta al branch remoto con lo stesso nome. */
async function target(repo: TestRepo | string, ref: string | null = null, at: string | null = null, warning: string | null = null): Promise<GroupTarget> {
  const plain = { repo: await repoId(typeof repo === 'string' ? repo : repo.path), ref, sha: at };
  return ref !== null && at !== null ? { ...plain, destination: ref.replace('refs/heads/', 'origin/'), warning } : plain;
}
async function preview(action: string, targets: GroupTarget[] = [], ws = 'w1'): Promise<GroupRow[]> {
  const reply = await client.post('/api/group/preview', { ws, action, targets });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body;
}
const byRef = (rows: GroupRow[]) => Object.fromEntries(rows.map((r) => [r.target.ref?.replace('refs/heads/', '') ?? '-', r]));

/** Esiti di un'esecuzione, nell'ordine dei bersagli. */
async function run(action: string, targets: GroupTarget[], onLine?: (line: any) => boolean | void, via = client): Promise<(GroupResult | undefined)[]> {
  const lines = await via.lines('/api/group/run', { ws: 'w1', action, targets }, onLine);
  expect(lines[0]).toEqual({ type: 'start', job: expect.any(String) });
  const results = lines.slice(1) as GroupResult[];
  expect(new Set(results.map((r) => JSON.stringify(r.target))).size).toBe(results.length);
  return targets.map((t) => results.find((r) => JSON.stringify(r.target) === JSON.stringify(t)));
}

describe('anteprima di push', () => {
  it('per tutto il workspace mostra ogni branch con commit da inviare e seleziona solo quelli già pubblicati', async () => {
    const repo = await develop();
    branch(repo, 'pari', { push: true });
    branch(repo, 'avanti', { push: true, more: 2 });
    branch(repo, 'mai-inviato', { more: 1 });
    branch(repo, 'eliminato', { push: true });
    branch(repo, 'divergente', { push: true, more: 1 });
    colleague(repo, 'divergente');
    branch(repo, 'indietro', { push: true });
    colleague(repo, 'indietro');
    repo.git('push', '-q', 'origin', ':eliminato');
    repo.git('branch', '-q', '--no-track', 'nuovo', 'origin/develop');
    repo.git('branch', '-q', '--no-track', 'concluso', 'origin/develop');
    repo.git('push', '-q', '-u', 'origin', 'concluso');
    repo.git('fetch', '-q', '--prune');
    repo.git('switch', '-q', 'develop');
    repo.commit('diretto');
    await use([repo]);

    const rows = byRef(await preview('push'));
    expect(Object.keys(rows).sort()).toEqual(['avanti', 'develop', 'divergente', 'eliminato', 'mai-inviato']);
    const id = await repoId(repo.path);
    expect(rows.avanti).toEqual({
      target: { repo: id, ref: heads('avanti'), sha: sha(repo, 'avanti'), destination: 'origin/avanti', warning: null },
      commits: 2, selected: true, skip: null, warning: null, destination: 'origin/avanti',
    });
    for (const [name, row] of Object.entries(rows)) expect([row.destination, row.target.destination, row.target.warning], name).toEqual([`origin/${name}`, `origin/${name}`, row.warning]);
    expect(rows['mai-inviato']).toMatchObject({ commits: 2, selected: false, skip: null, warning: 'Mai inviato: il push crea origin/mai-inviato' });
    expect(rows.eliminato).toMatchObject({ commits: 1, selected: false, skip: null, warning: 'origin/eliminato è stato eliminato dal remoto: il push lo ricrea' });
    expect(rows.develop).toMatchObject({ commits: 1, selected: false, skip: null, warning: 'Push diretto su develop' });
    expect(rows.divergente).toMatchObject({ commits: 1, selected: false, warning: null, skip: expect.stringContaining('divergenti') });
  });

  it('il branch di integrazione scelto a mano e i nomi protetti non sono selezionati', async () => {
    const repo = await makeRepo({ remote: true, branch: 'release/2' });
    repo.git('branch', '-q', '--no-track', 'main');
    repo.git('push', '-q', '-u', 'origin', 'main');
    repo.commit('diretto');
    repo.git('switch', '-q', 'main');
    repo.commit('su main');
    await use([repo], { integration: { [repo.path]: 'refs/remotes/origin/release/2' } });
    const rows = byRef(await preview('push'));
    expect(rows['release/2']).toMatchObject({ selected: false, warning: 'Push diretto su release/2' });
    expect(rows.main).toMatchObject({ selected: false, warning: 'Push diretto su main' });
  });

  it('quando la destinazione non è quella che ci si aspetta lo dice e non seleziona', async () => {
    const repo = await develop();
    branch(repo, 'lavoro');
    repo.git('push', '-q', 'origin', 'lavoro:feature/S3-9-x');
    repo.git('branch', '-q', '--set-upstream-to=origin/feature/S3-9-x');
    repo.commit('altro');
    branch(repo, 'da-ricreare');
    repo.git('push', '-q', 'origin', 'da-ricreare:vecchio-nome');
    repo.git('branch', '-q', '--set-upstream-to=origin/vecchio-nome');
    repo.git('push', '-q', 'origin', ':vecchio-nome');
    repo.git('fetch', '-q', '--prune');
    branch(repo, 'segue-develop');
    repo.git('branch', '-q', '--set-upstream-to=origin/develop');
    branch(repo, 'esiste');
    repo.git('push', '-q', 'origin', 'esiste');
    repo.commit('altro ancora');
    await use([repo]);
    const rows = byRef(await preview('push'));
    expect(rows.lavoro).toMatchObject({ destination: 'origin/feature/S3-9-x', commits: 1, selected: false, skip: null, warning: 'Il push va su origin/feature/S3-9-x, che ha un nome diverso' });
    expect(rows['da-ricreare']).toMatchObject({ selected: false, skip: null });
    expect(rows['da-ricreare']!.warning).toMatch(/origin\/vecchio-nome è stato eliminato.*ricrea/);
    expect(rows['da-ricreare']!.warning).toMatch(/nome diverso/);
    expect(rows['segue-develop']).toMatchObject({ commits: 1, selected: false, warning: 'Mai inviato: il push crea origin/segue-develop' });
    expect(rows.esiste).toMatchObject({ commits: 1, selected: false, warning: 'Non segue un branch remoto: il push va su origin/esiste, che esiste già' });
  });

  it('senza un branch di integrazione un branch eliminato dal remoto si vede con l\'avviso', async () => {
    const repo = await makeRepo({ remote: true, branch: 'trunk' });
    repo.git('switch', '-q', '-c', 'via');
    repo.commit('a');
    repo.git('push', '-q', '-u', 'origin', 'via');
    repo.git('push', '-q', 'origin', ':via');
    repo.git('fetch', '-q', '--prune');
    await use([repo]);
    expect(byRef(await preview('push')).via).toMatchObject({ commits: 1, selected: false, warning: expect.stringContaining('ricrea') });
  });

  it('un repository senza remoto, o che non si può leggere, ha una riga saltata con il motivo', async () => {
    const [good, local, gone] = [await develop(), await makeRepo(), await develop()];
    branch(good, 'avanti', { push: true, more: 1 });
    const several = await makeRepo();
    for (const name of ['uno', 'due']) several.git('remote', 'add', name, join(base, `${name}.git`));
    await use([good, local, gone, several]);
    expect((await client.get('/api/repos?ws=w1')).body).toHaveLength(4);
    renameSync(gone.path, `${gone.path}-via`);
    for (const action of ['push', 'pull', 'fetch']) {
      const rows = await preview(action);
      const of = async (repo: TestRepo) => { const { repo: id } = await target(repo); return rows.filter((r) => r.target.repo === id); };
      expect(await of(local), action).toEqual([expect.objectContaining({ selected: false, skip: 'Il repository non ha un remoto' })]);
      expect(await of(gone), action).toEqual([expect.objectContaining({ target: expect.objectContaining(await target(gone)), destination: null, selected: false, skip: expect.stringMatching(/Impossibile leggere/) })]);
      expect(await of(good), action).not.toEqual([]);
      if (action === 'push') expect(await of(several)).toEqual([expect.objectContaining({ selected: false, skip: expect.stringMatching(/più remoti/) })]);
    }
  });

  it('un branch compare una volta sola, qualunque worktree lo abbia aperto', async () => {
    const repo = await develop();
    branch(repo, 'avanti', { push: true, more: 1 });
    repo.git('switch', '-q', 'develop');
    const wt = join(dirname(repo.path), 'collegato');
    repo.git('worktree', 'add', '-q', wt, 'avanti');
    await use([repo]);
    const rows = await preview('push');
    expect(rows).toEqual([expect.objectContaining({ target: await target(repo, heads('avanti'), sha(repo, 'avanti')), selected: true })]);
    // Anche chiedendolo da tutti e due: dal worktree come branch corrente, dal principale per nome.
    expect(await preview('push', [await target(wt), await target(repo, heads('avanti'))])).toHaveLength(1);
  });

  it('con i bersagli indicati riguarda solo quelli: una riga senza ref vale il branch corrente', async () => {
    const repo = await develop();
    branch(repo, 'uno', { push: true, more: 1 });
    branch(repo, 'due', { push: true, more: 1 });
    const other = await develop();
    other.git('checkout', '-q', '--detach');
    await use([repo, other]);
    expect((await preview('push', [await target(repo)])).map((r) => r.target.ref)).toEqual([heads('due')]);
    const old = sha(repo, 'uno~1');
    expect((await preview('push', [await target(repo, heads('uno'), old)]))[0]!.target.sha).toBe(sha(repo, 'uno'));
    expect(await preview('push', [await target(other)])).toEqual([expect.objectContaining({ skip: expect.stringMatching(/HEAD è staccato/) })]);
    expect(await preview('push', [await target(repo, heads('assente'))])).toEqual([expect.objectContaining({ skip: 'Il branch non esiste più' })]);
    expect(await preview('push', [await target(repo, heads('develop'))])).toEqual([]);
  });
});

describe('anteprima di pull', () => {
  it('seleziona chi è indietro e salta con il motivo chi non può avanzare', async () => {
    const [behind, diverged, detached, pending, even] = [await develop(), await develop(), await develop(), await develop(), await develop()];
    for (const repo of [behind, diverged, detached, pending]) colleague(repo, 'develop');
    diverged.commit('mio');
    for (const repo of [behind, diverged, detached, pending]) repo.git('fetch', '-q');
    detached.git('checkout', '-q', '--detach');
    pending.git('switch', '-q', '-c', 'lato');
    pending.commit('lato');
    pending.git('switch', '-q', 'develop');
    pending.git('merge', '-q', '--no-ff', '--no-commit', 'lato');
    await use([behind, diverged, detached, pending, even]);
    const rows = await preview('pull');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({ target: await target(behind, heads('develop'), sha(behind)), commits: 1, selected: true, skip: null, warning: null, destination: 'origin/develop' });
    expect(rows[1]).toMatchObject({ commits: 1, selected: false, skip: expect.stringMatching(/divergenti/) });
    expect(rows[2]).toMatchObject({ target: await target(detached), selected: false, skip: expect.stringMatching(/HEAD è staccato/) });
    expect(rows[3]).toMatchObject({ selected: false, skip: expect.stringMatching(/merge in sospeso/) });
    expect(rows[4]).toMatchObject({ destination: 'origin/develop', commits: 0, selected: false, skip: null, warning: null });
  });

  it('il branch di un ticket che non è quello corrente si salta', async () => {
    const repo = await develop();
    branch(repo, 'feature/S3-1-a', { push: true });
    repo.git('switch', '-q', 'develop');
    await use([repo]);
    expect(await preview('pull', [await target(repo, heads('feature/S3-1-a'), sha(repo, 'feature/S3-1-a'))]))
      .toEqual([expect.objectContaining({ selected: false, skip: 'Non è il branch corrente' })]);
  });

  it('ogni worktree è una riga; chi segue un branch con un altro nome, o eliminato, non è selezionato', async () => {
    const repo = await develop();
    const dir = dirname(repo.path);
    branch(repo, 'via', { push: true });
    repo.git('switch', '-q', 'develop');
    repo.git('worktree', 'add', '-q', '--track', '-b', 'lavoro', join(dir, 'lavoro'), 'origin/develop');
    repo.git('worktree', 'add', '-q', join(dir, 'via'), 'via');
    repo.git('push', '-q', 'origin', ':via');
    colleague(repo, 'develop');
    repo.git('fetch', '-q', '--prune');
    await use([repo]);
    const rows = byRef(await preview('pull'));
    expect(Object.keys(rows).sort()).toEqual(['develop', 'lavoro', 'via']);
    expect(rows.develop).toMatchObject({ commits: 1, selected: true });
    const other = 'Il branch segue origin/develop, che ha un nome diverso: il pull ne riceve i commit';
    const { repo: id } = await target(join(dir, 'lavoro'));
    expect(rows.lavoro).toMatchObject({ target: { repo: id, sha: sha(repo, 'lavoro') }, destination: 'origin/develop', commits: 1, selected: false, skip: null, warning: other });
    expect(rows.via).toMatchObject({ selected: false, skip: 'origin/via non esiste più sul remoto' });
  });
});

describe('anteprima di fetch', () => {
  it('una riga per repository anche con 2 worktree', async () => {
    const repo = await develop();
    const wt = join(dirname(repo.path), 'collegato');
    repo.git('worktree', 'add', '-q', wt, '-b', 'altro');
    await use([repo]);
    const row = { target: { ...await target(repo), destination: null, warning: null }, commits: 0, selected: true, skip: null, warning: null, destination: null };
    expect(await preview('fetch')).toEqual([row]);
    expect(await preview('fetch', [await target(repo), await target(wt, heads('altro'), sha(repo))])).toEqual([row]);
  });
});

describe('esecuzione', () => {
  it('un errore non ferma gli altri', async () => {
    const repos = [await develop(), await develop(), await develop()];
    const before = refsOf(repos[1]!.remote!);
    for (const repo of repos) branch(repo, 'avanti', { push: true, more: 1 });
    script(join(repos[1]!.remote!, 'hooks', 'update'), 'echo "non si può" >&2; exit 1');
    await use(repos);
    const rows = await preview('push');
    expect(rows.map((r) => r.selected)).toEqual([true, true, true]);
    const results = await run('push', rows.map((r) => r.target));
    expect(results.map((r) => r!.ok)).toEqual([true, false, true]);
    expect(results[1]!.code).toBe('rejected');
    for (const i of [0, 2]) expect(refsOf(repos[i]!.remote!)[heads('avanti')]).toBe(sha(repos[i]!, 'avanti'));
    expect(refsOf(repos[1]!.remote!)[heads('avanti')]).toBe(sha(repos[1]!, 'avanti~1'));
    expect(before[heads('develop')]).toBe(refsOf(repos[1]!.remote!)[heads('develop')]);
  });

  it('un branch mosso dopo l\'anteprima dà "stale" e il remoto resta invariato; gli altri partono', async () => {
    const [moved, fine] = [await develop(), await develop()];
    for (const repo of [moved, fine]) branch(repo, 'avanti', { push: true, more: 1 });
    await use([moved, fine]);
    const targets = (await preview('push')).map((r) => r.target);
    moved.commit('arrivato dopo');
    const before = refsOf(moved.remote!);
    const results = await run('push', targets);
    expect(results.map((r) => [r!.ok, r!.code])).toEqual([[false, 'stale'], [true, undefined]]);
    expect(refsOf(moved.remote!)).toEqual(before);
    expect(refsOf(fine.remote!)[heads('avanti')]).toBe(sha(fine));
  });

  it('non parte ciò che l\'anteprima salta o non mostra; un branch con avviso scelto a mano parte', async () => {
    const repo = await develop();
    branch(repo, 'divergente', { push: true, more: 1 });
    colleague(repo, 'divergente');
    branch(repo, 'mai-inviato');
    repo.git('branch', '-q', '--no-track', 'nuovo', 'origin/develop');
    repo.git('branch', '-q', '--no-track', 'concluso', 'origin/develop');
    repo.git('push', '-q', '-u', 'origin', 'concluso');
    repo.git('push', '-q', 'origin', ':concluso');
    repo.git('fetch', '-q', '--prune');
    const local = await makeRepo();
    await use([repo, local]);
    const skip = byRef(await preview('push')).divergente!.skip;
    const before = refsOf(repo.remote!);
    const targets = await Promise.all(['divergente', 'nuovo', 'concluso', 'mai-inviato'].map((n) => target(repo, heads(n), sha(repo, n), n === 'mai-inviato' ? 'Mai inviato: il push crea origin/mai-inviato' : null)));
    targets.push(await target(local, heads('main'), sha(local)));
    const [diverged, fresh, done, chosen, alone] = await run('push', targets);
    expect(diverged).toEqual({ target: targets[0], ok: false, code: 'diverged', message: skip });
    expect(fresh).toMatchObject({ ok: false, code: 'stale' });
    expect(done).toMatchObject({ ok: false, code: 'stale' });
    expect(chosen).toMatchObject({ ok: true });
    expect(alone).toMatchObject({ ok: false, code: 'noRemote', message: 'Il repository non ha un remoto' });
    expect(refsOf(repo.remote!)).toEqual({ ...before, [heads('mai-inviato')]: sha(repo, 'mai-inviato') });
  });

  it('il pull avanza il branch mostrato; se nel frattempo è cambiato dà "stale" e non tocca nulla', async () => {
    const [fine, switched, moved] = [await develop(), await develop(), await develop()];
    const tip = colleague(fine, 'develop');
    for (const repo of [switched, moved]) colleague(repo, 'develop');
    for (const repo of [fine, switched, moved]) repo.git('fetch', '-q');
    await use([fine, switched, moved]);
    const rows = await preview('pull');
    expect(rows.map((r) => r.selected)).toEqual([true, true, true]);
    switched.git('switch', '-q', '-c', 'altro');
    const mine = moved.commit('nuovo');
    const results = await run('pull', rows.map((r) => r.target));
    expect(results.map((r) => r!.code)).toEqual([undefined, 'stale', 'stale']);
    expect(sha(fine)).toBe(tip);
    expect(sha(switched, 'develop')).toBe(rows[1]!.target.sha);
    expect(sha(moved)).toBe(mine);
  });

  it('il pull rifiutato usa lo stesso controllo e lo stesso testo dell\'anteprima', async () => {
    const [other, diverged, detached, gone, removed] = [await develop(), await develop(), await develop(), await develop(), await develop()];
    other.git('branch', '-q', 'lato');
    for (const repo of [diverged, detached]) colleague(repo, 'develop');
    diverged.commit('mio');
    diverged.git('fetch', '-q');
    const repos = [other, diverged, detached, gone, removed];
    await use(repos);
    expect((await client.get('/api/repos?ws=w1')).body).toHaveLength(5);
    const targets = await Promise.all(repos.map((repo) => target(repo, heads(repo === other ? 'lato' : 'develop'), sha(repo))));
    detached.git('checkout', '-q', '--detach');
    gone.git('update-ref', '-d', 'refs/remotes/origin/develop');
    renameSync(removed.path, `${removed.path}-via`);
    const before = [other, diverged, detached, gone].map((repo) => repo.git('for-each-ref'));
    const shown = await preview('pull', targets);
    const results = await run('pull', targets);
    expect(results.map((r) => r!.message)).toEqual(shown.map((r) => r.skip));
    expect(results[0]!.message).toBe('Non è il branch corrente');
    expect(results.map((r) => r!.code)).toEqual(['stale', 'diverged', 'stale', 'invalid', 'failed']);
    expect([other, diverged, detached, gone].map((repo) => repo.git('for-each-ref'))).toEqual(before);
  });

  it('due worktree già aggiornati si possono aggiornare insieme: il fetch del primo non rende superato il secondo', async () => {
    const repo = await develop();
    branch(repo, 'lato', { push: true });
    repo.git('switch', '-q', 'develop');
    repo.git('worktree', 'add', '-q', join(dirname(repo.path), 'lato'), 'lato');
    await use([repo]);
    const rows = await preview('pull');
    const tips = [colleague(repo, 'develop'), colleague(repo, 'lato')];
    expect((await run('pull', rows.map((r) => r.target))).map((r) => r!.ok)).toEqual([true, true]);
    expect([sha(repo, 'develop'), sha(repo, 'lato')]).toEqual(tips);
  });

  it('se la destinazione è cambiata dopo l\'anteprima dà "stale" e non invia nulla', async () => {
    const [repo, puller] = [await develop(), await develop()];
    branch(repo, 'f', { push: true, more: 1 });
    const fork = join(dirname(repo.path), 'fork.git');
    for (const r of [repo, puller]) {
      execFileSync('git', ['clone', '-q', '--bare', r.remote!, join(dirname(r.path), 'fork.git')]);
      r.git('remote', 'add', 'fork', join(dirname(r.path), 'fork.git'));
      r.git('fetch', '-q', 'fork');
    }
    await use([repo, puller]);
    const [push] = await preview('push', [await target(repo)]);
    const [pull] = await preview('pull', [await target(puller)]);
    expect([push!.destination, pull!.destination]).toEqual(['origin/f', 'origin/develop']);
    repo.git('branch', '-q', '--set-upstream-to=fork/f');
    puller.git('branch', '-q', '--set-upstream-to=fork/develop');
    const before = [refsOf(repo.remote!), refsOf(fork)];
    const [sent] = await run('push', [push!.target]);
    expect(sent).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('fork/f') });
    expect((await run('pull', [pull!.target]))[0]).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('fork/develop') });
    expect([refsOf(repo.remote!), refsOf(fork)]).toEqual(before);
    // Rivista l'anteprima, parte.
    expect((await run('push', (await preview('push', [await target(repo)])).map((r) => r.target)))[0]!.ok).toBe(true);
    expect(refsOf(fork)[heads('f')]).toBe(sha(repo));
  });

  it('se l\'avviso è cambiato dopo l\'anteprima dà "stale": un branch eliminato dal remoto non si ricrea di nascosto', async () => {
    const repo = await develop();
    branch(repo, 'f', { push: true, more: 1 });
    await use([repo]);
    const [row] = await preview('push');
    expect(row).toMatchObject({ selected: true, warning: null });
    repo.git('push', '-q', repo.remote!, ':f');
    repo.git('fetch', '-q', '--prune');
    const [result] = await run('push', [row!.target]);
    expect(result).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('ricrea') });
    expect(refsOf(repo.remote!)[heads('f')]).toBeUndefined();
  });

  it('un push che ricrea un branch mostrato come esistente lo dice', async () => {
    const repo = await develop();
    branch(repo, 'f', { push: true, more: 1 });
    branch(repo, 'nuovo');
    await use([repo]);
    const rows = byRef(await preview('push'));
    repo.git('push', '-q', repo.remote!, ':f'); // qui non si sa ancora
    const [again, created] = await run('push', [rows.f!.target, rows.nuovo!.target]);
    expect(again).toMatchObject({ ok: true, message: expect.stringContaining('origin/f non esisteva più sul remoto ed è stato ricreato') });
    expect(created).toMatchObject({ ok: true, message: expect.not.stringContaining('ricreato') });
    expect(refsOf(repo.remote!)[heads('f')]).toBe(sha(repo, 'f'));
  });

  it.skipIf(IS_WINDOWS)('un esito negativo porta la fine dell\'output di git, su righe intere e al massimo 8 KB', async () => {
    const [brief, long, fine] = [await develop(), await develop(), await develop()];
    for (const repo of [brief, long, fine]) branch(repo, 'f', { push: true, more: 1 });
    script(join(brief.remote!, 'hooks', 'update'), 'echo "serve un ticket" >&2; exit 1');
    script(join(long.remote!, 'hooks', 'update'), 'i=0; while [ $i -lt 2000 ]; do echo "riga è $i fine" >&2; i=$((i+1)); done; exit 1');
    await use([brief, long, fine]);
    const results = await run('push', (await preview('push')).map((r) => r.target));
    expect(results[0]!.output).toContain('serve un ticket');
    const output = results[1]!.output!;
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(output)).toBeGreaterThan(7000);
    expect(output.split('\n')[0]).toMatch(/^remote: riga è \d+ fine\s*$/);
    expect(output).toContain('riga è 1999 fine');
    expect(results[2]).toMatchObject({ ok: true });
    expect(results[2]).not.toHaveProperty('output');
  });

  it.skipIf(IS_WINDOWS)('anche un esito positivo porta l\'output, se il messaggio vi rimanda o se una regola di fetch è stata ignorata', async () => {
    const [hooked, ruled] = [await develop(), await develop()];
    for (const repo of [hooked, ruled]) { colleague(repo, 'develop'); repo.git('fetch', '-q'); }
    hook(hooked, 'post-merge', 'echo "dipendenze da aggiornare" >&2; kill -9 $PPID');
    ruled.git('config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
    await use([hooked, ruled]);
    const results = await run('pull', (await preview('pull')).map((r) => r.target));
    expect(results[0]).toMatchObject({ ok: true, message: expect.stringContaining('controlla l\'output'), output: expect.stringContaining('dipendenze da aggiornare') });
    expect(results[1]).toMatchObject({ ok: true, output: expect.stringContaining('non applica queste regole') });
  });

  it.skipIf(IS_WINDOWS)('fetch avviene una volta per repository anche con 2 worktree', async () => {
    const repo = await develop();
    const wt = join(dirname(repo.path), 'collegato');
    repo.git('worktree', 'add', '-q', wt, '-b', 'altro');
    const note = spyFetch(repo);
    const theirs = colleague(repo, 'develop');
    await use([repo]);
    const results = await run('fetch', [await target(repo), await target(wt)]);
    expect(results.map((r) => r!.ok)).toEqual([true, true]);
    expect(count(note)).toBe(1);
    expect(sha(repo, 'origin/develop')).toBe(theirs);
  });

  it.skipIf(IS_WINDOWS)('i bersagli ripetuti contano una volta, anche se il branch è chiesto da due worktree', async () => {
    const repo = await develop();
    const tip = branch(repo, 'avanti', { push: true, more: 1 });
    const wt = join(dirname(repo.path), 'collegato');
    repo.git('worktree', 'add', '-q', wt, '-b', 'altro');
    const note = join(repo.path, '.git', 'push-eseguiti');
    hook(repo, 'pre-push', `echo x >> '${note}'`);
    await use([repo]);
    const same = await target(repo, heads('avanti'), tip);
    const lines = await client.lines('/api/group/run', { ws: 'w1', action: 'push', targets: [same, same, await target(wt, heads('avanti'), tip)] });
    expect(lines.slice(1).map((l) => l.ok)).toEqual([true, true]); // una riga per ogni bersaglio diverso
    expect(count(note)).toBe(1);
  });

  it.skipIf(IS_WINDOWS)('al massimo 4 operazioni di rete insieme, e mai due sullo stesso repository', async () => {
    const repos = await Promise.all(Array.from({ length: 7 }, develop));
    const busy = join(base, 'in-corso');
    const log = join(base, 'contemporanee');
    mkdirSync(busy);
    const targets: GroupTarget[] = [];
    for (const [i, repo] of repos.entries()) {
      for (const name of ['uno', 'due']) targets.push(await target(repo, heads(name), branch(repo, name, { push: true, more: 1 })));
      hook(repo, 'pre-push', `mkdir '${busy}/${i}' || echo doppio >> '${log}-doppi'\nls '${busy}' | wc -l >> '${log}'\nsleep 0.3\nrmdir '${busy}/${i}'`);
    }
    await use(repos);
    expect((await run('push', targets)).every((r) => r!.ok)).toBe(true);
    const seen = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number);
    expect(seen).toHaveLength(14);
    expect(Math.max(...seen)).toBe(4);
    expect(existsSync(`${log}-doppi`)).toBe(false);
  });

  it('forcePush non è un\'azione accettata', async () => {
    const repo = await develop();
    const old = branch(repo, 'riscritto', { push: true });
    repo.git('commit', '-q', '--amend', '-m', 'corretto');
    await use([repo]);
    for (const path of ['/api/group/preview', '/api/group/run']) {
      const reply = await client.post(path, { ws: 'w1', action: 'forcePush', targets: [await target(repo, heads('riscritto'), sha(repo))] });
      expect([reply.status, reply.body.code], path).toEqual([400, 'invalid']);
    }
    expect(refsOf(repo.remote!)[heads('riscritto')]).toBe(old);
  });

  it('richieste non valide danno 400 prima di iniziare', async () => {
    const repo = await develop();
    const tip = branch(repo, 'avanti', { push: true, more: 1 });
    await use([repo]);
    const before = refsOf(repo.remote!);
    const good = await target(repo, heads('avanti'), tip);
    const bad: [string, unknown][] = [
      ['commit', [good]], ['', [good]], ['push', 'tutti'], ['push', [null]],
      ['push', [good, { ...good, repo: '0123456789abcdef' }]], ['push', [good, { ...good, repo: '../../etc' }]],
      ['push', [{ ...good, ref: 'HEAD' }]], ['push', [{ ...good, ref: '--all' }]], ['push', [{ ...good, ref: 'refs/heads/*' }]],
      ['push', [{ ...good, ref: 'refs/heads/a:refs/heads/develop' }]], ['push', [{ ...good, ref: 'refs/remotes/origin/avanti' }]], ['push', [{ ...good, ref: 'refs/heads/a..b' }]],
      ['push', [{ ...good, sha: 'HEAD' }]], ['push', [{ ...good, sha: tip.slice(0, 10) }]], ['push', [{ ...good, force: true }]],
      ['push', [{ ...good, destination: 1 }]], ['push', [{ ...good, warning: {} }]],
    ];
    for (const path of ['/api/group/preview', '/api/group/run']) {
      for (const [action, targets] of bad) {
        const reply = await client.post(path, { ws: 'w1', action, targets });
        expect([reply.status, reply.body.code], `${path} ${action} ${JSON.stringify(targets)}`).toEqual([400, 'invalid']);
      }
      expect((await client.post(path, { ws: 'nessuno', action: 'push', targets: [good] })).status).toBe(404);
      expect((await client.post(path, {})).status).toBe(400);
    }
    const { destination: _d, ...noDestination } = good;
    const { warning: _w, ...noWarning } = good;
    for (const targets of [[], [{ ...good, ref: null }], [{ ...good, sha: null }], [noDestination], [noWarning]]) {
      for (const action of targets.length ? ['push', 'pull'] : ['push', 'pull', 'fetch']) {
        expect((await client.post('/api/group/run', { ws: 'w1', action, targets })).status, action).toBe(400);
      }
    }
    expect(server.jobs()).toBe(0);
    expect(refsOf(repo.remote!)).toEqual(before);
  });
});

describe.skipIf(IS_WINDOWS)('un\'azione di gruppo è un lavoro come gli altri', () => {
  /** Repository con un push che resta fermo nell'hook finché non si crea il file "via". */
  async function held(n: number) {
    const repos = await Promise.all(Array.from({ length: n }, develop));
    const dir = mkdtempSync(join(base, 'fermi-'));
    const go = join(dir, 'via');
    const started = join(dir, 'partiti');
    const targets: GroupTarget[] = [];
    for (const repo of repos) {
      targets.push(await target(repo, heads('avanti'), branch(repo, 'avanti', { push: true, more: 1 })));
      hook(repo, 'pre-push', `echo x >> '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done`);
    }
    await use(repos);
    const arrived = () => repos.map((repo) => refsOf(repo.remote!)[heads('avanti')] === sha(repo, 'avanti'));
    return { repos, targets, started, arrived, release: () => writeFileSync(go, '') };
  }

  it('sopravvive alla chiusura della finestra e conta in jobs()', async () => {
    const { targets, started, arrived, release } = await held(6);
    await client.lines('/api/group/run', { ws: 'w1', action: 'push', targets }, (line) => line.type === 'start');
    await until(() => count(started) === 4);
    expect(server.jobs()).toBe(1);
    release();
    await until(() => server.jobs() === 0);
    expect(arrived()).toEqual(Array(6).fill(true));
  });

  it('annullando, chi non è partito dà "cancelled" e chi è in corso tiene il proprio esito', async () => {
    const { targets, started, arrived } = await held(6);
    let job = '';
    const running = run('push', targets, (line) => { if (line.type === 'start') job = line.job; });
    await until(() => count(started) === 4);
    expect((await client.post('/api/cancel', { job })).body).toEqual({ cancelled: true });
    const results = await running;
    expect(results.map((r) => r!.code)).toEqual(Array(6).fill('cancelled'));
    expect(results.filter((r) => r!.message === 'Operazione annullata')).toHaveLength(2);
    expect(results.filter((r) => /potrebbe averlo già ricevuto/.test(r!.message))).toHaveLength(4);
    expect(count(started)).toBe(4);
    expect(arrived()).toEqual(Array(6).fill(false));
    expect(server.jobs()).toBe(0);
  });

  it('si ritrova e si annulla anche dopo aver ricaricato la finestra', async () => {
    const before = Date.now();
    const { repos, targets, started } = await held(5);
    await client.lines('/api/group/run', { ws: 'w1', action: 'push', targets }, (line) => line.type === 'start');
    await until(() => count(started) === 4);
    const lone = (await target(repos[0]!)).repo; // in coda dietro al push
    const single = client.lines('/api/run', { ws: 'w1', repo: lone, operation: { op: 'stage', paths: ['.'] } });
    await until(() => server.jobs() === 2);
    const list = ((await client.get('/api/jobs?ws=w1')).body as JobInfo[]).filter((j) => j.ended === undefined);
    expect(list.map((j) => [j.kind, j.repos])).toEqual([['group-push', targets.map((t) => t.repo)], ['stage', [lone]]]);
    for (const job of list) {
      expect(job.started).toBeGreaterThanOrEqual(before);
      expect((await client.post('/api/cancel', { job: job.id })).body).toEqual({ cancelled: true });
    }
    expect((await single).at(-1)).toMatchObject({ ok: false, code: 'cancelled' });
    await until(() => server.jobs() === 0);
    // Dell'azione di gruppo restano gli esiti, per chi ha ricaricato la finestra; dell'operazione singola nulla.
    const left = ((await client.get('/api/jobs?ws=w1')).body as JobInfo[]).filter((j) => list.some((l) => l.id === j.id));
    expect(left.map((j) => [j.kind, j.ended! >= j.started, j.results!.map((r) => r.code)])).toEqual([['group-push', true, Array(5).fill('cancelled')]]);
  });

  it('gli esiti di un\'azione si chiedono mentre è in corso, e per dieci minuti dopo la fine', async () => {
    const { targets, started, release } = await held(5);
    await client.lines('/api/group/run', { ws: 'w1', action: 'push', targets }, (line) => line.type === 'start');
    await until(() => count(started) === 4);
    const read = async () => ((await client.get('/api/jobs?ws=w1')).body as JobInfo[]).filter((j) => j.targets?.[0]?.sha === targets[0]!.sha);
    expect(await read()).toEqual([expect.objectContaining({ targets, results: [] })]);
    expect((await read())[0]).not.toHaveProperty('ended');
    release();
    await until(() => server.jobs() === 0);
    const [done] = await read();
    const byRepo = (list: { target: GroupTarget }[]) => [...list].sort((a, b) => a.target.repo.localeCompare(b.target.repo));
    expect(byRepo(done!.results!)).toEqual(byRepo(targets.map((target) => ({ target }))).map(({ target }) => expect.objectContaining({ ok: true, target })));
    expect((await client.post('/api/cancel', { job: done!.id })).body).toEqual({ cancelled: false });
    const now = vi.spyOn(Date, 'now').mockReturnValue(done!.ended! + 10 * 60_000 + 1);
    try { expect(await read()).toEqual([]); } finally { now.mockRestore(); }
  });

  it('l\'elenco dei lavori riguarda il workspace chiesto, e vuole il token', async () => {
    const { repos, targets, started, release } = await held(1);
    await publish(workspace(repos), workspace([], { id: 'w2' }));
    await client.lines('/api/group/run', { ws: 'w1', action: 'push', targets }, (line) => line.type === 'start');
    await until(() => count(started) === 1);
    expect(((await client.get('/api/jobs?ws=w1')).body as JobInfo[]).filter((j) => j.ended === undefined)).toHaveLength(1);
    expect((await client.get('/api/jobs?ws=w2')).body).toEqual([]);
    expect((await client.get('/api/jobs')).status).toBe(400);
    expect((await client.get('/api/jobs?ws=nessuno')).status).toBe(404);
    expect((await client.raw({ path: '/api/jobs?ws=w1', token: false })).status).toBe(401);
    release();
    await until(() => server.jobs() === 0);
  });

  it('se il workspace cambia mentre un lavoro è in corso, l\'anteprima seguente usa la configurazione nuova', async () => {
    const { repos, targets, started, release } = await held(2);
    const running = run('push', targets);
    await until(() => count(started) === 2);
    await use([repos[0]!]);
    release();
    await running;
    expect(await preview('fetch')).toEqual([expect.objectContaining({ target: expect.objectContaining(await target(repos[0]!)) })]);
  });

  it('la chiusura del server lo interrompe', async () => {
    const { targets, started, arrived } = await held(5);
    const own = await start();
    const mine = await api(own);
    const running = mine.lines('/api/group/run', { ws: 'w1', action: 'push', targets }).catch(() => []);
    await until(() => count(started) === 4);
    await own.close();
    await running;
    expect(own.jobs()).toBe(0);
    expect(count(started)).toBe(4);
    expect(arrived()).toEqual(Array(5).fill(false));
  });
});

describe.skipIf(IS_WINDOWS)('un remoto che non risponde', () => {
  const forever = (go: string) => `while [ ! -e '${go}' ]; do sleep 0.05; done`;
  const logOf = async (repo: TestRepo) => client.get(`/api/log?ws=w1&repo=${(await target(repo)).repo}`);

  it('non blocca gli altri, né un\'altra azione, né le letture', async () => {
    limits.silentMs = 1500;
    const repos = await Promise.all(Array.from({ length: 12 }, develop));
    const go = join(base, 'via-muti');
    const mute = repos.slice(0, 8);
    const notes = mute.map((repo) => spyFetch(repo, forever(go)));
    await use(repos);
    try {
      const all = await Promise.all(repos.map((repo) => target(repo)));
      const first = run('fetch', [...all.slice(0, 4), ...all.slice(8, 10)]);
      const second = run('fetch', [...all.slice(4, 8), ...all.slice(10)]);
      await until(() => notes.reduce((n, note) => n + count(note), 0) === 4, 5000);
      const asked = performance.now();
      expect((await logOf(repos[0]!)).status).toBe(200);
      expect(performance.now() - asked).toBeLessThan(1000);
      const timeout = new Promise<never>((_, ko) => setTimeout(() => ko(new Error('i repository sani non sono partiti')), 12_000));
      for (const results of await Promise.race([Promise.all([first, second]), timeout])) {
        expect(results.map((r) => r!.ok)).toEqual([false, false, false, false, true, true]);
        expect(results[0]).toMatchObject({ code: 'failed', message: 'Fetch da origin non riuscito: il remoto non ha risposto' });
      }
    } finally { writeFileSync(go, ''); }
  });

  it('stage e commit su un repository che aspetta la rete, e nel suo worktree, rispondono subito', async () => {
    const repos = await Promise.all(Array.from({ length: 10 }, develop));
    const go = join(base, 'via-locali');
    const notes = repos.slice(0, 8).map((repo) => spyFetch(repo, forever(go)));
    const sane = repos[9]!;
    const wt = join(dirname(sane.path), 'collegato');
    sane.git('worktree', 'add', '-q', wt, '-b', 'altro');
    await use(repos);
    const group = run('fetch', await Promise.all(repos.map((repo) => target(repo))));
    try {
      await until(() => notes.reduce((n, note) => n + count(note), 0) === 4, 5000);
      await new Promise((r) => setTimeout(r, 300)); // anche gli altri sono in attesa
      for (const [path, name] of [[sane.path, 'develop'], [wt, 'altro']] as const) {
        const before = sha(sane, name);
        writeFileSync(join(path, 'x.txt'), name);
        const asked = performance.now();
        const { repo: id } = await target(path);
        for (const operation of [{ op: 'stage', paths: ['x.txt'] }, { op: 'commit', message: 'locale', amend: false }]) {
          const done = client.lines('/api/run', { ws: 'w1', repo: id, operation });
          const late = new Promise<never>((_, ko) => setTimeout(() => ko(new Error(`${operation.op} in ${name} aspetta la rete`)), 4000));
          expect((await Promise.race([done, late])).at(-1)).toMatchObject({ ok: true });
        }
        expect(performance.now() - asked).toBeLessThan(3000);
        expect(sha(sane, name)).not.toBe(before);
      }
      expect(server.jobs()).toBe(1);
    } finally { writeFileSync(go, ''); }
    expect((await group).every((r) => r!.ok)).toBe(true);
  });

  it('un\'azione singola passa davanti alle righe di un gruppo che aspettano, e si può annullare chi aspetta', async () => {
    const repos = await Promise.all(Array.from({ length: 10 }, develop));
    const order = join(base, 'ordine-avvio');
    const go = (i: number | string) => join(base, `via-avvio-${i}`);
    for (const [i, repo] of repos.entries()) spyFetch(repo, `echo ${i} >> '${order}'\nwhile [ ! -e '${go(i)}' ] && [ ! -e '${go('tutti')}' ]; do sleep 0.05; done`);
    await use(repos);
    const ids = await Promise.all(repos.map((repo) => target(repo)));
    const single = (i: number, onLine?: (line: any) => void) => client.lines('/api/run', { ws: 'w1', repo: ids[i]!.repo, operation: { op: 'fetch' } }, onLine);
    const group = run('fetch', ids.slice(0, 8));
    try {
      await until(() => count(order) === 4);
      await new Promise((r) => setTimeout(r, 300));
      let job = '';
      const dropped = single(9, (line) => { if (line.type === 'start') job = line.job; });
      const first = single(8);
      await until(() => server.jobs() === 3);
      await new Promise((r) => setTimeout(r, 300));
      await client.post('/api/cancel', { job });
      expect((await dropped).at(-1)).toMatchObject({ ok: false, code: 'cancelled', message: 'Operazione annullata' });
      const running = readFileSync(order, 'utf8').trim().split('\n');
      writeFileSync(go(running[0]!), '');
      await until(() => count(order) === 5, 5000);
      expect(readFileSync(order, 'utf8').trim().split('\n')[4]).toBe('8');
      writeFileSync(go('tutti'), '');
      expect((await first).at(-1)).toMatchObject({ ok: true });
    } finally { writeFileSync(go('tutti'), ''); }
    expect((await group).every((r) => r!.ok)).toBe(true);
    expect(readFileSync(order, 'utf8')).not.toContain('9');
  });

  it('un trasferimento lento con pochi oggetti non sembra un remoto che non risponde', async () => {
    limits.silentMs = 2000;
    const repo = await develop();
    const dir = join(base, 'collega-lento');
    execFileSync('git', ['clone', '-q', repo.remote!, dir], { stdio: 'ignore' });
    writeFileSync(join(dir, 'grande.bin'), randomBytes(1_000_000));
    for (const args of [['add', '-A'], ['-c', 'user.name=Collega', '-c', 'user.email=c@example.com', 'commit', '-q', '-m', 'un file grande'], ['push', '-q']]) execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    const slow = join(repo.path, '.git', 'lento.cjs');
    writeFileSync(slow, `
      const step = () => { const part = process.stdin.read(20_000) ?? process.stdin.read(); if (part) process.stdout.write(part); };
      process.stdin.on('end', () => process.exit(0));
      setInterval(step, 100);
    `);
    repo.git('config', 'remote.origin.uploadpack', script(join(repo.path, '.git', 'upload-lento'), `git-upload-pack "$@" | '${process.execPath}' '${slow}'`));
    await use([repo]);
    const before = performance.now();
    expect((await run('fetch', [await target(repo)]))[0]).toMatchObject({ ok: true });
    expect(performance.now() - before).toBeGreaterThan(2 * limits.silentMs); // il trasferimento è stato davvero lento
    expect(repo.git('cat-file', '-s', 'origin/develop:grande.bin').trim()).toBe('1000000');
  });

  it('dopo molte richieste a caso, con annullamenti, errori e chiusura, non resta occupato nulla', async () => {
    let seed = 8;
    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
    const repos = await Promise.all(Array.from({ length: 6 }, develop));
    const doubles = join(base, 'sovrapposti');
    for (const [i, repo] of repos.entries()) {
      const lock = join(base, `in-corso-${i}`);
      const alone = (body: string) => `mkdir '${lock}' 2>/dev/null || echo x >> '${doubles}'\n${body}\nrmdir '${lock}' 2>/dev/null`;
      hook(repo, 'pre-commit', alone('sleep 0.05'));
      hook(repo, 'pre-push', alone('sleep 0.05'));
      branch(repo, 'f', { push: true, more: 1 });
      if (i === 5) repo.git('remote', 'set-url', 'origin', join(base, 'non-esiste.git'));
      spyFetch(repo, 'sleep 0.05');
    }
    await use(repos);
    const own = await start();
    const mine = await api(own);
    const ids = await Promise.all(repos.map((repo) => target(repo)));
    const sent: Promise<any>[] = [];
    const codes = new Set<string>();
    const ask = (path: string, body: object) => {
      const drop = random(4) === 0 ? random(150) : null;
      sent.push(mine.lines(path, { ws: 'w1', ...body }, (line) => {
        if (line.type === 'start' && drop !== null) setTimeout(() => void mine.post('/api/cancel', { job: line.job }).catch(() => {}), drop);
        if ('ok' in line) codes.add(line.ok ? 'ok' : line.code);
      }).catch(() => []));
    };
    for (let i = 0; i < 40; i++) {
      const n = random(6);
      writeFileSync(join(repos[n]!.path, `${i}.txt`), `${i}`);
      const operations = [{ op: 'fetch' }, { op: 'stage', paths: ['.'] }, { op: 'commit', message: `n. ${i}`, amend: false }, { op: 'push', ref: heads('f'), sha: sha(repos[n]!, 'f') }];
      if (random(4) === 0) ask('/api/group/run', { action: 'fetch', targets: ids });
      else ask('/api/run', { repo: ids[n]!.repo, operation: operations[random(4)] });
      if (random(3) === 0) await new Promise((r) => setTimeout(r, random(80)));
    }
    await Promise.all(sent);
    expect([own.jobs(), queueState()]).toEqual([0, { running: 0, waiting: 0, slots: 0 }]);
    for (const code of ['ok', 'cancelled', 'failed']) expect([...codes]).toContain(code);
    expect(existsSync(doubles)).toBe(false);
    // E di nuovo, con la chiusura del server nel mezzo.
    for (let i = 0; i < 6; i++) ask('/api/group/run', { action: 'fetch', targets: ids });
    await until(() => queueState().slots === 4);
    await own.close();
    await Promise.all(sent);
    expect([own.jobs(), queueState()]).toEqual([0, { running: 0, waiting: 0, slots: 0 }]);
  });

  it('ferma anche il fetch di un pull singolo', async () => {
    limits.silentMs = 500;
    const repo = await develop();
    const go = join(base, 'via-pull');
    spyFetch(repo, forever(go));
    await use([repo]);
    const stop = setTimeout(() => writeFileSync(go, ''), 6000);
    const lines = await client.lines('/api/run', { ws: 'w1', repo: (await target(repo)).repo, operation: { op: 'pull' } });
    clearTimeout(stop);
    writeFileSync(go, '');
    expect(lines.at(-1)).toMatchObject({ ok: false, code: 'failed', message: 'Fetch da origin non riuscito: il remoto non ha risposto' });
  });

  it('un fetch lento che continua a dire qualcosa, o un hook pre-push silenzioso, non si fermano', async () => {
    limits.silentMs = 600;
    const repo = await develop();
    branch(repo, 'f', { push: true, more: 1 });
    const theirs = colleague(repo, 'develop');
    spyFetch(repo, 'for i in 1 2 3 4 5 6; do echo "ci sono" >&2; sleep 0.3; done');
    hook(repo, 'pre-push', 'sleep 1.5');
    await use([repo]);
    expect((await run('fetch', [await target(repo)]))[0]).toMatchObject({ ok: true });
    expect(sha(repo, 'origin/develop')).toBe(theirs);
    expect((await run('push', (await preview('push')).map((r) => r.target)))[0]).toMatchObject({ ok: true });
  });

  it('i posti di rete sono 4 per tutto il server, azioni singole comprese; i comandi locali partono comunque', async () => {
    const repos = await Promise.all(Array.from({ length: 6 }, develop));
    const go = join(base, 'via-posti');
    const started = join(base, 'posti-presi');
    const targets: GroupTarget[] = [];
    for (const repo of repos.slice(0, 4)) {
      targets.push(await target(repo, heads('f'), branch(repo, 'f', { push: true, more: 1 })));
      hook(repo, 'pre-push', `echo x >> '${started}'\n${forever(go)}`);
    }
    const note = spyFetch(repos[4]!);
    await use(repos);
    const group = run('push', targets);
    await until(() => count(started) === 4);
    const single = client.lines('/api/run', { ws: 'w1', repo: (await target(repos[4]!)).repo, operation: { op: 'fetch' } });
    repos[5]!.write('x.txt', 'x');
    expect((await client.lines('/api/run', { ws: 'w1', repo: (await target(repos[5]!)).repo, operation: { op: 'stage', paths: ['x.txt'] } })).at(-1)).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 500));
    const early = count(note);
    writeFileSync(go, '');
    expect((await group).every((r) => r!.ok)).toBe(true);
    expect((await single).at(-1)).toMatchObject({ ok: true });
    expect(early).toBe(0);
    expect(count(note)).toBe(1);
  });

  it('la destinazione si ricontrolla dopo l\'attesa di un posto di rete, non prima', async () => {
    const repos = await Promise.all(Array.from({ length: 5 }, develop));
    const go = join(base, 'via-attesa');
    const started = join(base, 'attesa-presi');
    for (const repo of repos) {
      branch(repo, 'f', { push: true, more: 1 });
      hook(repo, 'pre-push', `echo x >> '${started}'\n${forever(go)}`);
    }
    const last = repos[4]!;
    const fork = join(dirname(last.path), 'fork.git');
    execFileSync('git', ['clone', '-q', '--bare', last.remote!, fork]);
    last.git('remote', 'add', 'fork', fork);
    last.git('fetch', '-q', 'fork');
    await use(repos);
    const targets = (await preview('push')).map((r) => r.target);
    const group = run('push', targets.slice(0, 4));
    await until(() => count(started) === 4);
    const waiting = run('push', targets.slice(4));
    await new Promise((r) => setTimeout(r, 1000)); // il repository è libero, ma i posti sono tutti presi
    last.git('branch', '-q', '--set-upstream-to=fork/f');
    const before = refsOf(fork);
    writeFileSync(go, '');
    expect((await group).every((r) => r!.ok)).toBe(true);
    expect((await waiting)[0]).toMatchObject({ ok: false, code: 'stale' });
    expect(refsOf(fork)).toEqual(before);
  });

  it('chi aspetta il turno del proprio repository non occupa un posto di rete', async () => {
    const repos = await Promise.all(Array.from({ length: 5 }, develop));
    const go = join(base, 'via-turno');
    await use(repos);
    const commits = [];
    for (const repo of repos.slice(0, 4)) {
      hook(repo, 'pre-commit', forever(go));
      repo.write('x.txt', 'x');
      repo.git('add', '-A');
      commits.push(client.lines('/api/run', { ws: 'w1', repo: (await target(repo)).repo, operation: { op: 'commit', message: 'x', amend: false } }));
    }
    await until(() => server.jobs() === 4);
    await new Promise((r) => setTimeout(r, 300));
    const free = await target(repos[4]!);
    let early = false;
    const group = run('fetch', await Promise.all(repos.map((repo) => target(repo))), (line) => { if (line.target?.repo === free.repo && !existsSync(go)) early = true; });
    await Promise.race([until(() => early, 4000).catch(() => {}), group]);
    writeFileSync(go, '');
    expect((await group).every((r) => r!.ok)).toBe(true);
    await Promise.all(commits);
    expect(early).toBe(true);
  });
});

describe('fine dell\'output', () => {
  const HUGE = 5_000_000;
  const tailOf = (text: string, chunk = 65_536) => {
    const tail = outputTail();
    for (let i = 0; i < text.length; i += chunk) tail.add(text.slice(i, i + chunk));
    return tail.read();
  };

  it('una riga sola di 5 MB non blocca il server, qualunque sia la dimensione dei pezzi', () => {
    for (const chunk of [100, 65_536, HUGE]) {
      const start = performance.now();
      expect(tailOf('x'.repeat(HUGE), chunk)).toBe('x'.repeat(8192));
      expect(tailOf(`${'a\r'.repeat(HUGE / 2)}fine\n`, chunk)).toBe('fine');
      expect(tailOf(`${'\r'.repeat(HUGE)}fine`, chunk)).toBe('fine');
      expect(tailOf('\n'.repeat(HUGE / 10) + 'fine', chunk).trim()).toBe('fine');
      expect(performance.now() - start, String(chunk)).toBeLessThan(2000);
    }
  });

  it('se l\'ultima riga da sola supera 8 KB se ne tiene la fine, senza spezzare un carattere', () => {
    for (const [unit, bytes] of [['è', 2], ['€', 3], ['😀', 4]] as const) {
      for (const lead of ['', 'a', 'ab', 'abc']) {
        const text = tailOf(`prima riga\n${lead}${unit.repeat(9000)}${lead}\n`);
        expect(text).toBe(unit.repeat(Math.floor((8192 - lead.length) / bytes)) + lead);
      }
    }
  });

  it('tiene solo righe intere, e di una riga riscritta solo l\'ultima versione', () => {
    const chunked = (text: string) => [1, 2, 3, 7, 1000].map((n) => tailOf(text, n));
    for (const text of chunked('uno\r\ndue\n10%\r50%\r100%, fatto.\ntre\r')) expect(text).toBe('uno\ndue\n100%, fatto.\ntre');
    const long = 'y'.repeat(9000);
    expect(tailOf(`persa\n${long}\nfine\n`)).toBe('fine');
    expect(tailOf(`persa\n${'z'.repeat(8187)}\nfine\n`)).toBe(`${'z'.repeat(8187)}\nfine`);
    expect(tailOf(`persa\n${'z'.repeat(8188)}\nfine\n`)).toBe('fine');
    expect(tailOf('')).toBe('');
  });

  it.skipIf(IS_WINDOWS)('un hook che scrive una riga di 5 MB non ferma le altre richieste', async () => {
    const repo = await develop();
    branch(repo, 'f', { push: true, more: 1 });
    hook(repo, 'pre-push', `head -c ${HUGE} /dev/zero | tr '\\0' x >&2; exit 1`);
    await use([repo]);
    const [row] = await preview('push');
    const start = performance.now();
    const [result] = await run('push', [row!.target]);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(result).toMatchObject({ ok: false, code: 'failed' });
    expect(Buffer.byteLength(result!.output!)).toBeLessThanOrEqual(8192);
  });
});

const statusOf = async (repo: TestRepo | string, ws = 'w1'): Promise<RepoStatus> => (await client.lines(`/api/status?ws=${ws}&repo=${(await target(repo)).repo}`))[0];

describe('data dell\'ultimo fetch', () => {
  const breakRemote = (repo: TestRepo) => repo.git('remote', 'set-url', 'origin', join(base, 'non-esiste.git'));

  it('un fetch non riuscito lascia la data dell\'ultimo riuscito, anche se nessuno l\'aveva ancora letta', async () => {
    const repo = await develop();
    await use([repo]);
    expect((await statusOf(repo)).lastFetch).toBeNull();
    repo.git('fetch', '-q');
    const good = execFileSync('node', ['-p', `fs.statSync(${JSON.stringify(join(repo.path, '.git', 'FETCH_HEAD'))}).mtimeMs`], { encoding: 'utf8' }).trim();
    breakRemote(repo);
    expect((await run('fetch', [await target(repo)]))[0]!.ok).toBe(false);
    expect(String((await statusOf(repo)).lastFetch)).toBe(good);
  });

  it('un repository mai scaricato con successo non ha una data', async () => {
    const repo = await develop();
    breakRemote(repo);
    await use([repo]);
    await run('fetch', [await target(repo)]);
    expect((await statusOf(repo)).lastFetch).toBeNull();
  });

  it('sopravvive al riavvio, e un file perso o rovinato non fa danni', async () => {
    const repo = await develop();
    await use([repo]);
    await run('fetch', [await target(repo)]);
    const { lastFetch } = await statusOf(repo);
    expect(lastFetch).not.toBeNull();
    breakRemote(repo);
    expect((await run('fetch', [await target(repo)]))[0]!.ok).toBe(false);
    /** Come dopo un riavvio: moduli nuovi, memoria vuota. */
    const reread = async () => {
      vi.resetModules();
      const { readStatus } = await import('../server/git/read');
      const { repo: id } = await target(repo);
      return (await readStatus({ id, name: 'x', folder: '.', path: repo.path, main: null, favorite: false })).lastFetch;
    };
    expect(await reread()).toBe(lastFetch);
    const file = join(configDir(), 'fetches.json');
    for (const text of ['{ rotto', '[]', 'null', '{"fetches":3}', JSON.stringify({ fetches: { [join(repo.path, '.git')]: 'ieri' } }), JSON.stringify({ fetches: { [join(repo.path, '.git')]: 9e15 } })]) {
      writeFileSync(file, text);
      expect(await reread(), text).toBeNull();
    }
    rmSync(file);
    expect(await reread()).toBeNull();
    expect(readFileSync(join(configDir(), 'workspaces.json'), 'utf8')).not.toContain('fetches');
  });

  it('vale per tutti i worktree, e conta anche un fetch riuscito che non ha portato riferimenti', async () => {
    const repo = await develop();
    const wt = join(dirname(repo.path), 'collegato');
    repo.git('worktree', 'add', '-q', wt, '-b', 'altro');
    repo.git('tag', 'v1');
    repo.git('push', '-q', 'origin', 'v1');
    repo.git('config', '--add', 'remote.origin.fetch', 'refs/tags/*:refs/tags/*'); // secondo passaggio, senza tag nuovi
    await use([repo]);
    const start = Date.now() - 1000;
    expect((await run('fetch', [await target(wt)]))[0]!.ok).toBe(true);
    for (const path of [wt, repo.path]) expect((await statusOf(path)).lastFetch, path).toBeGreaterThan(start);
  });
});

describe('fetch automatico', () => {
  const MINUTE = 60_000;
  const fake = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.now() });
  /** Lascia il tempo di partire a un fetch che non deve partire. */
  const settle = () => new Promise((r) => setTimeout(r, 500));
  // Prima di tornare ai timer veri: un timer simulato rimasto attivo non scatterebbe più.
  afterEach(() => use([]));
  const w = (id: string, repos: TestRepo[], autoFetchMinutes: number | null) => workspace(repos, { id, autoFetchMinutes });

  it.skipIf(IS_WINDOWS)('con autoFetchMinutes a 10 il fetch del workspace parte ogni 10 minuti; con null non parte mai', async () => {
    fake();
    const [on, off] = [await develop(), await develop()];
    const [noteOn, noteOff] = [spyFetch(on), spyFetch(off)];
    await publish(w('w1', [on], 10), w('w2', [off], null));
    vi.advanceTimersByTime(9 * MINUTE);
    await settle();
    expect(count(noteOn)).toBe(0);
    const theirs = colleague(on, 'develop');
    vi.advanceTimersByTime(MINUTE);
    await until(() => count(noteOn) === 1);
    await until(() => sha(on, 'origin/develop') === theirs);
    await settle();
    vi.advanceTimersByTime(10 * MINUTE);
    await until(() => count(noteOn) === 2);
    await settle();
    expect(count(noteOn)).toBe(2);
    expect(count(noteOff)).toBe(0);
  });

  it.skipIf(IS_WINDOWS)('segue la configurazione: cambia intervallo, si ferma, e un salvataggio che non lo riguarda non lo rimanda', async () => {
    fake();
    const repo = await develop();
    const note = spyFetch(repo);
    await use([repo], { autoFetchMinutes: 60 });
    await use([repo], { autoFetchMinutes: 5 });
    vi.advanceTimersByTime(4 * MINUTE);
    await use([repo], { autoFetchMinutes: 5, name: 'altro nome' });
    vi.advanceTimersByTime(MINUTE);
    await until(() => count(note) === 1);
    await settle();
    await use([repo], { autoFetchMinutes: null });
    vi.advanceTimersByTime(120 * MINUTE);
    await settle();
    expect(count(note)).toBe(1);
  });

  it.skipIf(IS_WINDOWS)('un repository in due workspace si scarica una volta per intervallo, e due worktree una volta sola', async () => {
    fake();
    const repo = await develop();
    repo.git('worktree', 'add', '-q', join(dirname(repo.path), 'collegato'), '-b', 'altro');
    const note = spyFetch(repo);
    await publish(w('w1', [repo], 10), w('w2', [repo], 10));
    for (const round of [1, 2]) {
      vi.advanceTimersByTime(10 * MINUTE);
      await until(() => count(note) === round);
      await settle();
      expect(count(note)).toBe(round);
    }
  });

  it.skipIf(IS_WINDOWS)('salta chi è stato scaricato da meno dell\'intervallo, ma un giro lungo non fa perdere il successivo', async () => {
    fake();
    const [manual, slow] = [await develop(), await develop()];
    const go = join(base, 'via-giro');
    const [noteManual, noteSlow] = [spyFetch(manual), spyFetch(slow, `while [ ! -e '${go}' ]; do sleep 0.05; done`)];
    await use([manual, slow], { autoFetchMinutes: 10 });
    vi.advanceTimersByTime(7 * MINUTE);
    expect((await run('fetch', [await target(manual)]))[0]!.ok).toBe(true);
    vi.advanceTimersByTime(3 * MINUTE);
    await until(() => count(noteSlow) === 1);
    await settle();
    expect(count(noteManual)).toBe(1);
    vi.advanceTimersByTime(MINUTE / 2); // finisce mezzo minuto dopo essere partito
    writeFileSync(go, '');
    await settle();
    vi.advanceTimersByTime(9.5 * MINUTE);
    await until(() => count(noteSlow) === 2 && count(noteManual) === 2);
    await settle();
  });

  it.skipIf(IS_WINDOWS)('comincia da chi non si scarica da più tempo', async () => {
    const repos = await Promise.all(Array.from({ length: 4 }, develop));
    const order = join(base, 'ordine');
    const hours = [2, 5, 1, null]; // da quante ore; null: mai
    for (const [i, repo] of repos.entries()) {
      if (hours[i] !== null) {
        repo.git('fetch', '-q');
        const at = new Date(Date.now() - hours[i]! * 60 * MINUTE);
        utimesSync(join(repo.path, '.git', 'FETCH_HEAD'), at, at);
      }
      spyFetch(repo, `echo ${hours[i]} >> '${order}'; sleep 0.${i + 3}`);
    }
    fake();
    await use(repos, { autoFetchMinutes: 10 });
    vi.advanceTimersByTime(10 * MINUTE);
    await until(() => count(order) === 4);
    const seen = readFileSync(order, 'utf8').trim().split('\n');
    expect([seen.slice(0, 2).sort(), seen.slice(2)]).toEqual([['5', 'null'], ['2', '1']]);
    await settle();
  });

  it.skipIf(IS_WINDOWS)('non si sovrappone a sé stesso e salta un repository con un\'operazione in corso', async () => {
    fake();
    const [slow, busy] = [await develop(), await develop()];
    const go = join(base, 'via-lento');
    const note = spyFetch(slow, `while [ ! -e '${go}' ]; do sleep 0.05; done`);
    const noteBusy = spyFetch(busy);
    const hold = join(base, 'via-commit');
    hook(busy, 'pre-commit', `while [ ! -e '${hold}' ]; do sleep 0.05; done`);
    busy.write('x.txt', 'x');
    busy.git('add', '-A');
    await use([slow, busy], { autoFetchMinutes: 1 });
    const commit = client.lines('/api/run', { ws: 'w1', repo: (await target(busy)).repo, operation: { op: 'commit', message: 'x', amend: false } });
    await until(() => server.jobs() === 1);
    await settle();
    vi.advanceTimersByTime(MINUTE);
    await until(() => count(note) === 1);
    vi.advanceTimersByTime(MINUTE);
    await settle();
    expect(count(note)).toBe(1);
    expect(count(noteBusy)).toBe(0);
    writeFileSync(go, '');
    writeFileSync(hold, '');
    expect((await commit).at(-1)).toMatchObject({ ok: true });
    await settle();
    vi.advanceTimersByTime(MINUTE);
    await until(() => count(note) === 2 && count(noteBusy) === 1);
    await settle();
  });

  it.skipIf(IS_WINDOWS)('con la rete ferma i fetch automatici non occupano tutti i processi git', async () => {
    fake();
    const repos = await Promise.all(Array.from({ length: 10 }, develop));
    const go = join(base, 'via-tutti');
    const notes = repos.map((repo) => spyFetch(repo, `while [ ! -e '${go}' ]; do sleep 0.05; done`));
    const started = () => notes.reduce((n, note) => n + count(note), 0);
    await publish(w('w1', repos.slice(0, 5), 10), w('w2', repos.slice(5), 10));
    vi.advanceTimersByTime(10 * MINUTE);
    await until(() => started() === 2);
    await settle();
    expect(started()).toBe(2);
    expect((await statusOf(repos[9]!, 'w2')).branch).toBe('develop');
    writeFileSync(go, '');
    await until(() => started() === 10);
    await settle();
  });

  it.skipIf(IS_WINDOWS)('un\'operazione dell\'utente non aspetta un fetch automatico fermo sulla rete', async () => {
    fake();
    const repo = await develop();
    const note = spyFetch(repo, 'sleep 60');
    await use([repo], { autoFetchMinutes: 1 });
    vi.advanceTimersByTime(MINUTE);
    await until(() => count(note) === 1);
    repo.write('x.txt', 'x');
    const before = performance.now();
    const lines = await client.lines('/api/run', { ws: 'w1', repo: (await target(repo)).repo, operation: { op: 'stage', paths: ['x.txt'] } });
    expect(lines.at(-1)).toMatchObject({ ok: true });
    expect(performance.now() - before).toBeLessThan(8000);
  });

  it('un errore di rete non mostra avvisi e resta la data dell\'ultimo fetch riuscito', async () => {
    const repo = await develop();
    repo.git('fetch', '-q');
    await use([repo], { autoFetchMinutes: 10 });
    const { lastFetch } = await statusOf(repo);
    expect(lastFetch).not.toBeNull();
    repo.git('remote', 'set-url', 'origin', join(base, 'non-esiste.git'));
    const events: any[] = [];
    void client.lines('/api/events', undefined, (e) => { events.push(e); }).catch(() => {});
    await until(() => events.length > 0);
    const errors = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const head = join(repo.path, '.git', 'FETCH_HEAD');
    fake();
    await use([repo], { autoFetchMinutes: 11 });
    vi.advanceTimersByTime(11 * MINUTE);
    await until(() => readFileSync(head, 'utf8') === '');
    await settle();
    expect((await statusOf(repo)).lastFetch).toBe(lastFetch);
    expect(errors).not.toHaveBeenCalled();
    expect(events.filter((e) => !['alive', 'changed', 'workspaces'].includes(e.type))).toEqual([]);
    expect(server.jobs()).toBe(0);
  });

  it.skipIf(IS_WINDOWS)('non apre mai richieste di credenziali o passphrase', async () => {
    fake();
    const repo = await develop();
    const asked = join(base, 'chiesto');
    const seen = join(base, 'ambiente-ssh');
    const ask = script(join(base, 'chiedi'), `echo x >> '${asked}'; echo x`);
    // Al posto di ssh: annota cosa gli permetterebbe di chiedere, poi usa git come per un indirizzo https che vuole le credenziali.
    const ssh = script(join(base, 'ssh-finto'), [
      `echo "$SSH_ASKPASS_REQUIRE|$SSH_ASKPASS|$GIT_ASKPASS|$GIT_TERMINAL_PROMPT|$GCM_INTERACTIVE" > '${seen}.tmp'`,
      'printf "protocol=https\\nhost=esempio.invalid\\n\\n" | git credential fill >/dev/null 2>&1',
      `mv '${seen}.tmp' '${seen}'; exit 255`,
    ].join('\n'));
    repo.git('config', 'core.sshCommand', ssh);
    repo.git('config', 'ssh.variant', 'simple'); // altrimenti git lo avvia anche per capire di che programma si tratta
    repo.git('config', 'core.askPass', ask);
    repo.git('remote', 'set-url', 'origin', 'ssh://git@esempio.invalid/x.git');
    const saved = process.env.SSH_ASKPASS;
    process.env.SSH_ASKPASS = ask;
    try {
      await use([repo], { autoFetchMinutes: 1 });
      vi.advanceTimersByTime(MINUTE);
      await until(() => existsSync(seen));
      expect(readFileSync(seen, 'utf8').trim()).toBe('never|||0|never');
      expect(existsSync(asked)).toBe(false);
      await settle();
      // Un fetch chiesto dall'utente invece può chiedere: la prova vale.
      await run('fetch', [await target(repo)]);
      expect(existsSync(asked)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.SSH_ASKPASS; else process.env.SSH_ASKPASS = saved;
    }
  });

  it('gli intervalli sotto 1 minuto o troppo lunghi sono rifiutati, e un file scritto a mano non li attiva', async () => {
    const repo = await develop();
    await use([repo]);
    for (const minutes of [0, 0.5, -10, 1441, 1e12]) {
      const reply = await client.put('/api/workspaces', [workspace([repo], { autoFetchMinutes: minutes })]);
      expect([reply.status, reply.body.code], String(minutes)).toEqual([400, 'invalid']);
    }
    await use([repo], { autoFetchMinutes: 1 });
    await use([repo]);
    const created = vi.spyOn(globalThis, 'setInterval');
    await saveWorkspaces([workspace([repo], { autoFetchMinutes: 0.001 })]);
    const own = await start();
    await settle();
    expect(created.mock.calls.filter(([, ms]) => ms !== 20_000)).toEqual([]);
    await own.close();
  });

  it.skipIf(IS_WINDOWS)('il timer parte all\'avvio, non tiene vivo il processo e si ferma alla chiusura', async () => {
    const repo = await develop();
    const note = spyFetch(repo);
    await use([repo]);
    await saveWorkspaces([workspace([repo], { autoFetchMinutes: 10 })]);
    const created = vi.spyOn(globalThis, 'setInterval');
    const real = await start();
    await settle();
    const timers = created.mock.calls.flatMap(([, ms], i) => (ms === 10 * MINUTE ? [created.mock.results[i]!.value as NodeJS.Timeout] : []));
    expect(timers).toHaveLength(1);
    expect(timers[0]!.hasRef()).toBe(false);
    await real.close();
    created.mockRestore();

    fake();
    const own = await start();
    await settle();
    vi.advanceTimersByTime(10 * MINUTE);
    await until(() => count(note) === 1);
    await own.close();
    vi.advanceTimersByTime(60 * MINUTE);
    await settle();
    expect(count(note)).toBe(1);
  });
});
