import { join } from 'node:path';
import { TestBed } from '@angular/core/testing';
import { startServer } from '../../../../server/http/server';
import type { GroupAction } from '../../../../shared/api';
import { cleanupFixtures, makeRepo, type TestRepo } from '../../../../test/fixtures';
import { branchIndex } from '../overview/tickets-view';
import { workspace } from '../testing/fake-api';
import { Api } from './api';
import { pullsAlone, pushOf, shortRef, stateOf, stateOfRepo } from './branch-state';
import { marksOf } from './repos';

type Server = Awaited<ReturnType<typeof startServer>>;

/** Il conteggio sui pulsanti ripete le regole dell'anteprima: qui si controlla che dicano le stesse cose, in ogni stato. */
describe('i conteggi e l\'anteprima vera del server', () => {
  let server: Server;
  let api: Api;

  beforeAll(async () => {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    server = await startServer({ port: 0, webDir: repo.path });
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => real(new URL(path, `http://127.0.0.1:${server.port}`), init));
    localStorage.clear();
    history.replaceState(null, '', `/#c=${server.newCode()}`);
    TestBed.resetTestingModule();
    api = TestBed.inject(Api);
    await api.openSession();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    localStorage.clear();
    await server.close();
    cleanupFixtures();
  });

  const make = (repo: TestRepo, name: string, from = 'develop') => { repo.git('switch', '-q', '-c', name, from); };
  const sent = (repo: TestRepo, name: string) => { make(repo, name); repo.commit(`${name} inviato`); repo.git('push', '-q', '-u', 'origin', name); };
  /** Toglie al branch il suo ultimo commit, che resta sul remoto. */
  const back = (repo: TestRepo) => repo.git('reset', '-q', '--hard', 'HEAD~1');

  /** Un branch per ogni stato, più quelli in cui il nome o la protezione cambiano la risposta. */
  async function everyState(branch: string): Promise<TestRepo> {
    const repo = await makeRepo({ remote: true, branch });
    const start = () => repo.git('switch', '-q', branch);
    const pushed = (name: string) => { start(); repo.git('switch', '-q', '-c', name); repo.commit(`${name} uno`); repo.commit(`${name} due`); repo.git('push', '-q', '-u', 'origin', name); };
    start(); repo.git('switch', '-q', '-c', 'T-1-nuovo');
    start(); repo.git('switch', '-q', '-c', 'T-1-mai-inviato'); repo.commit('mai inviato');
    pushed('T-1-avanti'); repo.commit('da inviare');
    pushed('T-1-indietro'); back(repo);
    pushed('T-1-divergente'); back(repo); repo.commit('altro');
    pushed('T-1-inviato');
    pushed('T-1-concluso'); repo.git('switch', '-q', branch); repo.git('merge', '-q', '--no-ff', '-m', 'unisce', 'T-1-concluso'); repo.git('push', '-q', 'origin', branch);
    pushed('T-1-da-controllare'); repo.git('push', '-q', 'origin', '--delete', 'T-1-da-controllare');
    // Segue un branch con un altro nome: il push va lì, e l'anteprima avvisa.
    pushed('T-1-altro-nome'); repo.git('branch', '-q', '-m', 'T-1-rinominato'); repo.commit('da inviare');
    if (branch !== 'develop') { pushed('develop'); repo.commit('protetto anche qui'); }
    if (branch !== 'main') { pushed('main'); repo.commit('protetto anche qui'); }
    repo.git('switch', '-q', branch); repo.commit('direttamente sull\'integrazione');
    repo.git('fetch', '-q', '--prune');
    return repo;
  }

  async function read(repos: TestRepo[], over: object = {}) {
    await api.saveWorkspaces([workspace('w1', { roots: [], extra: repos.map((r) => r.path), ticketPattern: 'T-\\d+', ...over })]);
    const list = await api.repos('w1');
    const status = new Map();
    for await (const line of api.status('w1')) status.set(line.id, line);
    const index = branchIndex(await api.tickets('w1'), { repos: list, status });
    return { list, status, index };
  }
  const preview = (action: GroupAction) => api.groupPreview('w1', action, []);

  it.each(['develop', 'trunk'])('push con integrazione in %s: stessi branch selezionati, mostrati e saltati', async (branch) => {
    const repo = await everyState(branch);
    // Scelta a mano: con un develop sul remoto quella automatica sarebbe sempre lui.
    const { index, status, list } = await read([repo], { integration: { [repo.path]: `refs/remotes/origin/${branch}` } });
    const rows = await preview('push');
    const said = new Map(rows.map((r) => [shortRef(r.target.ref!), r.skip !== null ? 'blocked' : r.selected ? 'ready' : 'confirm']));
    const counted = [...index.values()];
    // Ogni stato c'è davvero: altrimenti la prova non direbbe nulla.
    expect(new Set(counted.map((b) => b.state))).toEqual(new Set(['new', 'unpublished', 'diverged', 'ahead', 'behind', 'done', 'check', 'pushed']));
    const integration = status.get(list[0]!.id)!.integration;
    expect(Object.fromEntries(counted.map((b) => [shortRef(b.ref), pushOf(b, integration)])))
      .toEqual(Object.fromEntries(counted.map((b) => [shortRef(b.ref), said.get(shortRef(b.ref)) ?? null])));
    // Il branch di integrazione non è tra i ticket: l'anteprima lo mostra, ma mai selezionato.
    expect(said.get(branch)).toBe('confirm');
  });

  it.each(['develop', 'trunk'])('con integrazione in %s un branch aperto ha gli stessi numeri e lo stesso stato del suo ticket', async (branch) => {
    const repo = await everyState(branch);
    // Come i worktree degli agenti: nati dal branch di integrazione remoto, che per questo seguono.
    repo.git('worktree', 'add', '-q', '-b', 'T-1-agente', join(repo.path, '..', 'agente'), `origin/${branch}`);
    repo.git('-C', join(repo.path, '..', 'agente'), 'commit', '-q', '--allow-empty', '-m', 'agente');
    const names = repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads/T-1-*').split('\n').filter((name) => name && name !== 'T-1-agente');
    for (const [n, name] of names.entries()) repo.git('worktree', 'add', '-q', join(repo.path, '..', `aperto-${n}`), name);
    const { list, status } = await read([repo], { integration: { [repo.path]: `refs/remotes/origin/${branch}` } });
    const infos = new Map((await api.tickets('w1')).flatMap((t) => t.groups.flatMap((g) => g.branches)).filter((b) => !b.remoteOnly).map((b) => [shortRef(b.branch.ref), b.branch]));
    const open = list.filter((r) => r.main !== null).map((r) => status.get(r.id)!);
    expect(open.length).toBe(names.length + 1);
    const label = (state: { kind: string; up?: number; down?: number; text: string } | null) => state && [state.kind, state.text, state.up, state.down];
    for (const s of open) {
      const info = infos.get(s.branch!)!;
      expect([s.branch, s.upstream, s.ahead, s.behind]).toEqual([s.branch, info.upstream && info.upstream.replace('refs/remotes/', ''), info.ahead, info.behind]);
      expect([s.branch, label(stateOfRepo(s, info))]).toEqual([s.branch, label(stateOf(info, false))]);
      expect([s.branch, marksOf(list.find((r) => r.id === s.id)!, s).filter((m) => m.kind === 'push' || m.kind === 'pull').map((m) => m.text)]).toEqual([s.branch, [info.ahead, info.behind].filter(Boolean).map(String)]);
    }
    expect(infos.get('T-1-agente')).toMatchObject({ state: 'unpublished', upstream: null });
  }, 30_000);

  it('push senza branch di integrazione', async () => {
    const repo = await makeRepo({ remote: true, branch: 'trunk' });
    make(repo, 'T-1-eliminato', 'trunk'); repo.commit('uno'); repo.git('push', '-q', '-u', 'origin', 'T-1-eliminato'); repo.git('push', '-q', 'origin', '--delete', 'T-1-eliminato');
    make(repo, 'T-1-avanti', 'trunk'); repo.git('push', '-q', '-u', 'origin', 'T-1-avanti'); repo.commit('due');
    const { index } = await read([repo]);
    const said = new Map((await preview('push')).map((r) => [shortRef(r.target.ref!), r.selected ? 'ready' : 'confirm']));
    for (const b of index.values()) expect([shortRef(b.ref), pushOf(b, null)]).toEqual([shortRef(b.ref), said.get(shortRef(b.ref)) ?? null]);
    expect(said.get('T-1-eliminato')).toBe('confirm');
  });

  it('pull: stessi repository selezionati, in ogni stato del branch corrente', async () => {
    const repos: TestRepo[] = [];
    const add = async (change: (repo: TestRepo) => void) => { const repo = await makeRepo({ remote: true, branch: 'develop' }); sent(repo, 'T-1'); repo.commit('ancora'); repo.git('push', '-q'); change(repo); repos.push(repo); };
    await add(back);
    await add((r) => { back(r); r.commit('divergente'); });
    await add((r) => r.commit('avanti'));
    await add(() => {});
    await add((r) => { back(r); r.git('branch', '-q', '-m', 'altro-nome'); });
    await add((r) => { back(r); r.git('branch', '-q', '--unset-upstream'); });
    await add((r) => { back(r); r.git('switch', '-q', '--detach'); });
    await add((r) => { r.git('push', '-q', 'origin', '--delete', 'T-1'); });
    await add((r) => { r.git('switch', '-q', '-c', 'lato', 'HEAD~2'); r.commit('x', { 'a.txt': '1\n' }); r.git('switch', '-q', 'T-1'); back(r); r.commit('y', { 'a.txt': '2\n' }); try { r.git('merge', 'lato'); } catch { /* il conflitto è voluto */ } });
    const { status } = await read(repos);
    const rows = await preview('pull');
    expect(rows.map((r) => [r.target.repo, r.selected]).sort()).toEqual([...status.values()].map((s) => [s.id, pullsAlone(s)]).sort());
    expect(rows.filter((r) => r.selected).length).toBe(1);
  });
});
