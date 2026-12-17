import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, Workspace } from '../shared/api';
import { git, GitError } from '../server/git/run';
import { buildTickets, ScanMemory } from '../server/workspace/tickets';
import { repoId } from '../server/workspace/discover';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

vi.mock('../server/git/run', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/git/run')>();
  return { ...original, git: vi.fn(original.git) };
});

beforeAll(async () => { await makeRepo(); });
afterAll(() => cleanupFixtures());

function workspace(over: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: [], order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

async function info(r: TestRepo, name = 'repo', main: string | null = null): Promise<RepoInfo> {
  return { id: await repoId(r.path), name, folder: '.', path: r.path, main, favorite: false };
}

// Repository con develop e i branch dati, ciascuno con un commit, non ancora inviati.
async function repoWith(...branches: string[]): Promise<TestRepo> {
  const r = await makeRepo({ remote: true, branch: 'develop' });
  for (const name of branches) {
    r.git('switch', '-c', name, 'develop');
    r.commit(name);
  }
  r.git('switch', 'develop');
  return r;
}

const names = (t: { groups: { name: string }[] }) => t.groups.map((g) => g.name);

async function bare(dir: string): Promise<string> {
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init', '-q', '--bare', dir]);
  return dir;
}

describe('buildTickets', () => {
  it('raggruppa per codice e poi per nome del branch', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await repoWith('feature/S3-1-a', 'feature/S3-1-b');
    const tickets = await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.code).toBe('S3-1');
    expect(tickets[0]!.groups.map((g) => [g.name, g.branches.length])).toEqual([['feature/S3-1-a', 2], ['feature/S3-1-b', 1]]);
    expect(tickets[0]!.groups[0]!.branches.map((x) => x.repo)).toEqual([(await info(a)).id, (await info(b)).id]);
  });

  it('segue l\'ordine del workspace', async () => {
    const a = await repoWith('feature/S3-9-x');
    const b = await repoWith('feature/S3-2-x');
    const c = await repoWith('feature/S3-5-x');
    const repos = [await info(c, 'c'), await info(a, 'a'), await info(b, 'b')];
    expect((await buildTickets(workspace(), repos)).map((t) => t.code)).toEqual(['S3-5', 'S3-9', 'S3-2']);
    expect((await buildTickets(workspace(), [...repos].reverse())).map((t) => t.code)).toEqual(['S3-2', 'S3-9', 'S3-5']);
  });

  it('aggiunge come remoteOnly lo stesso ticket presente solo sul remoto di un altro repository', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await repoWith('feature/S3-1-a', 'feature/S3-1-c');
    b.git('push', '-u', 'origin', 'feature/S3-1-a');
    b.git('push', 'origin', 'feature/S3-1-c');
    b.git('branch', '-D', 'feature/S3-1-a', 'feature/S3-1-c');
    const ticket = (await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]))[0]!;
    expect(names(ticket)).toEqual(['feature/S3-1-a', 'feature/S3-1-c']);
    const remote = ticket.groups[0]!.branches[1]!;
    expect(remote).toMatchObject({ repo: (await info(b)).id, remoteOnly: true });
    expect(remote.branch).toMatchObject({ ref: 'refs/remotes/origin/feature/S3-1-a', upstream: 'refs/remotes/origin/feature/S3-1-a', state: 'pushed', missing: 1 });
    expect(ticket.groups[0]!.branches[0]!.remoteOnly).toBe(false);
  });

  it('non elenca la copia remota di un branch che esiste anche in locale', async () => {
    const a = await repoWith('feature/S3-1-a');
    a.git('push', '-u', 'origin', 'feature/S3-1-a');
    const ticket = (await buildTickets(workspace(), [await info(a)]))[0]!;
    expect(ticket.groups.flatMap((g) => g.branches)).toHaveLength(1);
  });

  it('non elenca ticket presenti solo sul remoto', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await repoWith('feature/S3-7-z');
    b.git('push', 'origin', 'feature/S3-7-z');
    b.git('branch', '-D', 'feature/S3-7-z');
    expect((await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')])).map((t) => t.code)).toEqual(['S3-1']);
  });

  it('i branch senza codice stanno in code: null, i branch di integrazione non compaiono', async () => {
    const a = await repoWith('feature/senza-codice', 'feature/S3-3-a');
    const tickets = await buildTickets(workspace(), [await info(a)]);
    expect(tickets.map((t) => t.code)).toEqual(['S3-3', null]);
    expect(names(tickets[1]!)).toEqual(['feature/senza-codice']);
    expect(tickets.flatMap((t) => names(t))).not.toContain('develop');
  });

  it('un ticket con soli branch done ha closed: true e sta in fondo', async () => {
    const a = await repoWith('feature/S3-1-a', 'feature/S3-2-a');
    a.git('push', '-u', 'origin', 'feature/S3-1-a');
    a.git('merge', '--no-ff', '-m', 'merge', 'feature/S3-1-a');
    a.git('push', 'origin', 'develop');
    const tickets = await buildTickets(workspace(), [await info(a)]);
    expect(tickets.map((t) => [t.code, t.closed])).toEqual([['S3-2', false], ['S3-1', true]]);
  });

  it('salta un repository che non risponde senza fermare gli altri', async () => {
    const a = await repoWith('feature/S3-1-a');
    const broken = { ...(await info(a, 'rotto')), id: 'x', path: '/percorso/che/non/esiste' };
    expect((await buildTickets(workspace(), [broken, await info(a, 'a')])).map((t) => t.code)).toEqual(['S3-1']);
  });

  it('i worktree collegati non duplicano i branch del principale', async () => {
    const a = await repoWith('feature/S3-1-a');
    const wt = `${a.path}-wt`;
    a.git('worktree', 'add', wt, 'feature/S3-1-a');
    const main = await info(a, 'a');
    const linked = { ...(await info(a, 'wt')), id: 'wt', path: wt, main: main.id };
    const ticket = (await buildTickets(workspace(), [main, linked]))[0]!;
    expect(ticket.groups.flatMap((g) => g.branches)).toHaveLength(1);
  });

  it('un\'espressione non valida dà errore "invalid" e non blocca gli altri workspace', async () => {
    const a = await repoWith('feature/S3-1-a');
    const repos = [await info(a)];
    const error = await buildTickets(workspace({ ticketPattern: '([' }), repos).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).code).toBe('invalid');
    expect((await buildTickets(workspace(), repos)).map((t) => t.code)).toEqual(['S3-1']);
  });

  it('usa la prima corrispondenza nel nome e distingue le maiuscole', async () => {
    const a = await repoWith('feature/S3-1-vedi-S3-2', 'feature/s3-3-minuscolo');
    const tickets = await buildTickets(workspace(), [await info(a)]);
    expect(tickets.map((t) => t.code)).toEqual(['S3-1', null]);
  });

  it('la seconda chiamata a dati invariati non esegue git cherry', async () => {
    const a = await repoWith('feature/S3-1-a');
    const repos = [await info(a)];
    const cherry = () => vi.mocked(git).mock.calls.filter(([, args]) => args.includes('--cherry-mark')).length;
    vi.mocked(git).mockClear();
    const first = await buildTickets(workspace(), repos);
    expect(cherry()).toBe(1);
    vi.mocked(git).mockClear();
    expect(await buildTickets(workspace(), repos)).toEqual(first);
    expect(cherry()).toBe(0);
  });

  it('due worktree orfani dello stesso repository non duplicano i branch', async () => {
    const a = await repoWith('feature/S3-1-a');
    const w1 = `${a.path}-w1`;
    const w2 = `${a.path}-w2`;
    a.git('worktree', 'add', '--detach', w1);
    a.git('worktree', 'add', '--detach', w2);
    const repos = [{ ...(await info(a, 'w1')), id: 'w1', path: w1 }, { ...(await info(a, 'w2')), id: 'w2', path: w2 }];
    const ticket = (await buildTickets(workspace(), repos))[0]!;
    expect(ticket.groups.flatMap((g) => g.branches)).toHaveLength(1);
  });

  it('un branch remoto già in develop è remoteOnly done', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await repoWith('feature/S3-1-a');
    b.git('push', '-u', 'origin', 'feature/S3-1-a');
    b.git('switch', 'develop');
    b.git('merge', '--no-ff', '-m', 'merge', 'feature/S3-1-a');
    b.git('push', 'origin', 'develop');
    b.git('branch', '-D', 'feature/S3-1-a');
    const ticket = (await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]))[0]!;
    expect(ticket.groups[0]!.branches[1]).toMatchObject({ remoteOnly: true, branch: { state: 'done', missing: 0 } });
    expect(ticket.closed).toBe(false);
  });

  it('considera tutti i remoti', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await repoWith('feature/S3-1-b');
    const other = await bare(`${b.path}-altro.git`);
    b.git('remote', 'add', 'altro', other);
    b.git('push', 'altro', 'feature/S3-1-b');
    b.git('branch', '-D', 'feature/S3-1-b');
    const ticket = (await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]))[0]!;
    const remote = ticket.groups.find((g) => g.name === 'feature/S3-1-b')!.branches[0]!;
    expect(remote).toMatchObject({ remoteOnly: true, branch: { ref: 'refs/remotes/altro/feature/S3-1-b', state: 'pushed' } });
  });

  it('senza branch di integrazione il remoto-only è pushed con missing null', async () => {
    const a = await repoWith('feature/S3-1-a');
    const b = await makeRepo({ remote: true });
    b.git('switch', '-c', 'feature/S3-1-r');
    b.commit('uno');
    b.git('push', 'origin', 'feature/S3-1-r');
    b.git('switch', 'main');
    b.git('branch', '-D', 'feature/S3-1-r');
    const ticket = (await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]))[0]!;
    expect(ticket.groups.find((g) => g.name === 'feature/S3-1-r')!.branches[0]!.branch).toMatchObject({ state: 'pushed', missing: null, late: null });
  });

  it('se la lettura dei branch remoti fallisce il ticket non è chiuso', async () => {
    const a = await repoWith('feature/S3-1-a');
    a.git('push', '-u', 'origin', 'feature/S3-1-a');
    a.git('switch', 'develop');
    a.git('merge', '--no-ff', '-m', 'merge', 'feature/S3-1-a');
    a.git('push', 'origin', 'develop');
    const b = await repoWith();
    b.git('switch', '-c', 'feature/S3-1-r', 'develop');
    b.commit('solo remoto');
    b.git('push', 'origin', 'feature/S3-1-r');
    b.git('switch', 'develop');
    b.git('branch', '-D', 'feature/S3-1-r');
    const repos = [await info(a, 'a'), await info(b, 'b')];
    // Prima lettura con un'espressione che non vede il branch remoto: riempie la cache dei branch locali.
    expect((await buildTickets(workspace({ ticketPattern: 'S3-1-a' }), repos))[0]).toMatchObject({ closed: true });
    const original = vi.mocked(git).getMockImplementation()!;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) =>
      args.includes('--cherry-mark') ? Promise.reject(new Error('guasto')) : original(cwd, args, opts)) as typeof git);
    try {
      expect((await buildTickets(workspace(), repos))[0]).toMatchObject({ code: 'S3-1', closed: false });
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
  });

  async function doneA(): Promise<TestRepo> {
    const a = await repoWith('feature/S3-1-a');
    a.git('push', '-u', 'origin', 'feature/S3-1-a');
    a.git('switch', 'develop');
    a.git('merge', '--no-ff', '-m', 'merge', 'feature/S3-1-a');
    a.git('push', 'origin', 'develop');
    return a;
  }

  it('un riferimento mosso durante la lettura non fa perdere il repository né chiudere il ticket', async () => {
    const a = await doneA();
    const b = await repoWith('feature/S3-1-b', 'feature/S3-9-altro');
    const old = b.git('rev-parse', 'feature/S3-9-altro').trim();
    const original = vi.mocked(git).getMockImplementation()!;
    let moved = false;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => {
      if (cwd === b.path && args[0] === 'for-each-ref' && args.some((x) => x.includes('ahead-behind')) && !moved) {
        moved = true;
        b.git('branch', '-f', 'feature/S3-9-altro', 'develop');
      }
      return original(cwd, args, opts);
    }) as typeof git);
    try {
      const tickets = await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]);
      expect(moved).toBe(true);
      const s31 = tickets.find((t) => t.code === 'S3-1')!;
      expect(s31.closed).toBe(false);
      expect(s31.groups.flatMap((g) => g.branches.map((x) => x.repo))).toContain((await info(b)).id);
      expect(tickets.find((t) => t.code === 'S3-9')!.groups[0]!.branches[0]!.branch.sha).toBe(old);
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
  });

  it('un repository che non si legge impedisce di chiudere i ticket (percorso inesistente)', async () => {
    const a = await doneA();
    const broken = { ...(await info(a, 'rotto')), id: 'x', path: '/percorso/che/non/esiste' };
    const tickets = await buildTickets(workspace(), [await info(a, 'a'), broken]);
    expect(tickets.map((t) => [t.code, t.closed])).toEqual([['S3-1', false]]);
  });

  it('un repository la cui scansione fallisce impedisce di chiudere i ticket', async () => {
    const a = await doneA();
    const b = await repoWith('feature/S3-1-b');
    const original = vi.mocked(git).getMockImplementation()!;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) =>
      cwd === b.path && args[0] === 'for-each-ref' ? Promise.reject(new Error('guasto')) : original(cwd, args, opts)) as typeof git);
    try {
      expect((await buildTickets(workspace(), [await info(a, 'a'), await info(b, 'b')]))[0]).toMatchObject({ code: 'S3-1', closed: false });
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
  });
});

describe('buildTickets rilegge solo ciò che serve', () => {
  /** I repository in cui si è eseguito git durante il lavoro dato, con quanti processi. */
  async function during<T>(work: () => Promise<T>): Promise<{ result: T; ran: Record<string, number> }> {
    vi.mocked(git).mockClear();
    const result = await work();
    const ran: Record<string, number> = {};
    for (const [cwd] of vi.mocked(git).mock.calls) ran[cwd] = (ran[cwd] ?? 0) + 1;
    return { result, ran };
  }
  const fresh = (ws: Workspace, repos: RepoInfo[]) => buildTickets(ws, repos);

  async function three() {
    const [a, b, c] = [await repoWith('feature/S3-1-a'), await repoWith('feature/S3-1-a', 'feature/S3-2-b'), await repoWith('feature/S3-3-c')];
    const repos = [await info(a, 'a'), await info(b, 'b'), await info(c, 'c')];
    const memory = new ScanMemory();
    const ws = workspace();
    await buildTickets(ws, repos, memory);
    return { a, b, c, repos, memory, ws };
  }

  it('senza cambiamenti non esegue git, e dà lo stesso risultato', async () => {
    const { repos, memory, ws } = await three();
    const { result, ran } = await during(() => buildTickets(ws, repos, memory, []));
    expect(ran).toEqual({});
    expect(result).toEqual(await fresh(ws, repos));
  });

  it('un commit in un repository fa leggere solo quello, con pochi processi', async () => {
    const { b, repos, memory, ws } = await three();
    b.git('switch', 'feature/S3-2-b');
    b.commit('ancora');
    const { result, ran } = await during(() => buildTickets(ws, repos, memory, [repos[1]!.id]));
    expect(Object.keys(ran)).toEqual([b.path]);
    expect(ran[b.path]).toBeLessThanOrEqual(12);
    expect(result).toEqual(await fresh(ws, repos));
  });

  it('un worktree indicato vale per il suo repository principale', async () => {
    const { a, repos, memory, ws } = await three();
    const path = `${a.path}-wt`;
    a.git('worktree', 'add', path, 'feature/S3-1-a');
    const list = [repos[0]!, { ...repos[0]!, id: 'wt', path, main: repos[0]!.id }, ...repos.slice(1)];
    const { result, ran } = await during(() => buildTickets(ws, list, memory, ['wt']));
    expect(Object.keys(ran)).toEqual([a.path]);
    expect(result).toEqual(await fresh(ws, list));
    expect(result[0]!.groups[0]!.branches[0]!.branch.worktree).toBe(path);
  });

  it('di due worktree orfani dello stesso repository basta indicare quello che non si legge', async () => {
    const a = await repoWith('feature/S3-1-a');
    const [w1, w2] = [`${a.path}-w1`, `${a.path}-w2`];
    for (const path of [w1, w2]) a.git('worktree', 'add', '--detach', path);
    const repos = [{ ...(await info(a, 'w1')), id: 'w1', path: w1 }, { ...(await info(a, 'w2')), id: 'w2', path: w2 }];
    const memory = new ScanMemory();
    await buildTickets(workspace(), repos, memory);
    a.git('branch', 'feature/S3-8-nuovo');
    expect((await buildTickets(workspace(), repos, memory, ['w2'])).map((t) => t.code)).toEqual(['S3-1', 'S3-8']);
  });

  it('un branch nuovo in un repository fa comparire i suoi gemelli remoti negli altri, senza rileggerne i riferimenti', async () => {
    const { a, b, repos, memory, ws } = await three();
    b.git('switch', '-c', 'feature/S3-7-r', 'develop');
    b.commit('solo remoto');
    b.git('push', 'origin', 'feature/S3-7-r');
    b.git('switch', 'develop');
    b.git('branch', '-D', 'feature/S3-7-r');
    await buildTickets(ws, repos, memory, [repos[1]!.id]);
    a.git('branch', 'feature/S3-7-r', 'develop');
    const { result } = await during(() => buildTickets(ws, repos, memory, [repos[0]!.id]));
    expect(result.find((t) => t.code === 'S3-7')!.groups[0]!.branches.map((x) => [x.repo, x.remoteOnly])).toEqual([[repos[0]!.id, false], [repos[1]!.id, true]]);
    expect(vi.mocked(git).mock.calls.filter(([cwd, args]) => cwd === b.path && args.includes('refs/heads'))).toEqual([]);
    expect(result).toEqual(await fresh(ws, repos));
    // Già contati: alla lettura dopo non serve più nulla.
    expect((await during(() => buildTickets(ws, repos, memory, []))).ran).toEqual({});
  });

  it('un altro branch di integrazione fa rileggere solo il repository per cui è scelto', async () => {
    const { b, repos, memory, ws } = await three();
    b.git('switch', '-c', 'rilascio', 'develop');
    b.commit('rilascio');
    b.git('push', 'origin', 'rilascio');
    await buildTickets(ws, repos, memory, [repos[1]!.id]);
    const chosen = workspace({ integration: { [b.path]: 'refs/remotes/origin/rilascio' } });
    const { result, ran } = await during(() => buildTickets(chosen, repos, memory, []));
    expect(Object.keys(ran)).toEqual([b.path]);
    expect(result).toEqual(await fresh(chosen, repos));
    expect(result).not.toEqual(await fresh(ws, repos));
    // Tolta la scelta si torna a prima.
    expect(await buildTickets(ws, repos, memory, [])).toEqual(await fresh(ws, repos));
  });

  it('segnare concluso un branch fa rileggere solo il suo repository', async () => {
    const { a, repos, memory, ws } = await three();
    a.git('push', '-u', 'origin', 'feature/S3-1-a');
    a.git('push', 'origin', '--delete', 'feature/S3-1-a');
    const state = (tickets: Awaited<ReturnType<typeof buildTickets>>) => tickets[0]!.groups[0]!.branches[0]!.branch.state;
    expect(state(await buildTickets(ws, repos, memory, [repos[0]!.id]))).toBe('check');
    const marked = workspace({ done: { [a.path]: { 'refs/heads/feature/S3-1-a': a.git('rev-parse', 'feature/S3-1-a').trim() } } });
    const { result, ran } = await during(() => buildTickets(marked, repos, memory, []));
    expect(Object.keys(ran)).toEqual([a.path]);
    expect(state(result)).toBe('done');
    expect(state(await buildTickets(ws, repos, memory, []))).toBe('check');
  });

  it('un\'altra espressione dei ticket raggruppa di nuovo', async () => {
    const { repos, memory } = await three();
    const other = workspace({ ticketPattern: 'S3-[12]' });
    const { result, ran } = await during(() => buildTickets(other, repos, memory, []));
    expect(ran).toEqual({});
    expect(result).toEqual(await fresh(other, repos));
    expect(result.map((t) => t.code)).toEqual(['S3-1', 'S3-2', null]);
  });

  it('segue l\'elenco: chi non c\'è più sparisce, chi è nuovo o ha un altro percorso si legge, l\'ordine è quello di adesso', async () => {
    const { a, b, repos, memory, ws } = await three();
    const d = await repoWith('feature/S3-4-d');
    const next = [await info(d, 'd'), repos[2]!, repos[0]!];
    const { result, ran } = await during(() => buildTickets(ws, next, memory, []));
    expect(Object.keys(ran)).toEqual([d.path]);
    expect(result.map((t) => t.code)).toEqual(['S3-4', 'S3-3', 'S3-1']);
    const moved = [{ ...repos[0]!, path: b.path }];
    expect((await during(() => buildTickets(ws, moved, memory, []))).ran[b.path]).toBeGreaterThan(0);
    expect((await during(() => buildTickets(ws, [repos[0]!], memory, []))).ran[a.path]).toBeGreaterThan(0);
  });

  it('un repository toccato si rilegge anche se chi chiede non lo indica', async () => {
    const { a, c, repos, memory, ws } = await three();
    a.git('branch', 'feature/S3-5-a');
    c.git('branch', 'feature/S3-6-c');
    memory.touch([repos[2]!.id]);
    const result = await buildTickets(ws, repos, memory, [repos[0]!.id]);
    expect(result).toEqual(await fresh(ws, repos));
  });

  it('un cambiamento durante la lettura non va perso: la lettura dopo lo vede', async () => {
    const { a, repos, memory, ws } = await three();
    const original = vi.mocked(git).getMockImplementation()!;
    let once = false;
    vi.mocked(git).mockImplementation((async (cwd: string, args: string[], opts?: never) => {
      const out = await original(cwd, args, opts);
      if (cwd === a.path && args.includes('refs/heads') && !once) {
        once = true;
        a.git('branch', 'feature/S3-5-a');
        memory.touch([repos[0]!.id]);
      }
      return out;
    }) as typeof git);
    try { await buildTickets(ws, repos, memory, [repos[0]!.id]); } finally { vi.mocked(git).mockImplementation(original); }
    expect(once).toBe(true);
    expect(await buildTickets(ws, repos, memory, [])).toEqual(await fresh(ws, repos));
  });

  it('una lettura lenta non rimette il risultato vecchio al posto di quello nuovo', async () => {
    const { a, repos, memory, ws } = await three();
    const original = vi.mocked(git).getMockImplementation()!;
    let release = () => {};
    const gate = new Promise<void>((ok) => { release = ok; });
    let held = false;
    vi.mocked(git).mockImplementation((async (cwd: string, args: string[], opts?: never) => {
      const out = await original(cwd, args, opts);
      if (cwd === a.path && args.includes('refs/heads') && !held) { held = true; await gate; }
      return out;
    }) as typeof git);
    try {
      const slow = buildTickets(ws, repos, memory, [repos[0]!.id]);
      await vi.waitFor(() => expect(held).toBe(true));
      a.git('branch', 'feature/S3-5-a');
      await buildTickets(ws, repos, memory, [repos[0]!.id]);
      release();
      await slow;
    } finally { vi.mocked(git).mockImplementation(original); }
    expect(await buildTickets(ws, repos, memory, [])).toEqual(await fresh(ws, repos));
  });

  it('una lettura non riuscita non si conserva', async () => {
    const { a, repos, memory, ws } = await three();
    const original = vi.mocked(git).getMockImplementation()!;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) =>
      cwd === a.path ? Promise.reject(new Error('guasto')) : original(cwd, args, opts)) as typeof git);
    try { expect((await buildTickets(ws, repos, memory, [repos[0]!.id])).flatMap((t) => t.groups.flatMap((g) => g.branches.map((x) => x.repo)))).not.toContain(repos[0]!.id); } finally { vi.mocked(git).mockImplementation(original); }
    expect(await buildTickets(ws, repos, memory, [])).toEqual(await fresh(ws, repos));
  });

  it('un fetch che sposta develop costa poco anche con molti branch, ognuno con i suoi commit', async () => {
    const names = Array.from({ length: 15 }, (_, n) => `feature/S3-${n}-x`);
    const a = await repoWith(...names);
    const repos = [await info(a)];
    const memory = new ScanMemory();
    await buildTickets(workspace(), repos, memory);
    const sha = a.git('commit-tree', '-p', 'origin/develop', '-m', 'altrui', 'develop^{tree}').trim();
    a.git('update-ref', 'refs/remotes/origin/develop', sha);
    const { result, ran } = await during(() => buildTickets(workspace(), repos, memory, [repos[0]!.id]));
    expect(result.every((t) => t.groups[0]!.branches[0]!.branch.late === 1)).toBe(true);
    expect(ran[a.path]).toBeLessThanOrEqual(22);
  }, 30_000);

  it('senza indicare nulla si rilegge tutto, anche ciò che nessuno ha segnalato', async () => {
    const { a, repos, memory, ws } = await three();
    a.git('branch', 'feature/S3-5-a');
    expect((await buildTickets(ws, repos, memory, [])).map((t) => t.code)).not.toContain('S3-5');
    expect(await buildTickets(ws, repos, memory)).toEqual(await fresh(ws, repos));
  });
});
