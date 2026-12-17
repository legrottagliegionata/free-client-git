import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RepoInfo, RepoStatus, Workspace } from '../shared/api';
import { git } from '../server/git/run';
import { repoId } from '../server/workspace/discover';
import { missedChanges, readStatuses, StatusMemory } from '../server/workspace/status';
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

describe('lo stato di un repository e dei suoi worktree', () => {
  interface Member { info: RepoInfo; git(...args: string[]): string; commit(message: string): void }
  let count = 0;

  /** Repository con develop sul remoto e tanti worktree, ognuno sul suo branch inviato e con un commit in più. */
  async function family(worktrees: number) {
    const repo = await makeRepo({ remote: true, branch: 'develop' });
    const base = { folder: '.', favorite: false };
    const main = await repoId(repo.path);
    const member = (info: RepoInfo): Member => {
      const run = (...args: string[]) => repo.git('-C', info.path, ...args);
      return { info, git: run, commit(message) { const file = `f${++count}.txt`; writeFileSync(join(info.path, file), message); run('add', file); run('commit', '-q', '-m', message); } };
    };
    const members = [member({ ...base, id: main, name: 'work', path: repo.path, main: null })];
    for (let n = 1; n <= worktrees; n++) {
      const path = join(repo.path, '..', `wt-${n}`);
      repo.git('worktree', 'add', '-q', '-b', `feature/S3-${n}`, path, 'develop');
      const wt = member({ ...base, id: await repoId(path), name: `wt-${n}`, path, main });
      wt.git('push', '-q', '-u', 'origin', 'HEAD');
      wt.commit(`lavoro ${n}`);
      members.push(wt);
    }
    return { repo, members };
  }

  async function read(ws: Workspace, members: Member[], memory: StatusMemory, full: Member[] = members): Promise<RepoStatus[]> {
    const lines: RepoStatus[] = [];
    const shared = members.filter((m) => !full.includes(m)).map((m) => m.info);
    await readStatuses(ws, { full: full.map((m) => m.info), shared }, memory, (line) => lines.push(line));
    return members.map((m) => lines.find((l) => l.id === m.info.id)!);
  }
  const fresh = (ws: Workspace, members: Member[]) => read(ws, members, new StatusMemory());

  async function during<T>(work: () => Promise<T>): Promise<{ result: T; ran: string[]; statusIn: string[] }> {
    vi.mocked(git).mockClear();
    const result = await work();
    const calls = vi.mocked(git).mock.calls;
    return { result, ran: calls.map(([, args]) => args[0]!), statusIn: calls.filter(([, args]) => args.includes('status')).map(([cwd]) => cwd) };
  }

  it('dopo un commit in uno, git status si esegue solo lì, e il resto una volta per tutti', async () => {
    const { members } = await family(14);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    const one = members[3]!;
    one.commit('ancora');
    memory.touch([one.info.id]);
    const { result, ran, statusIn } = await during(() => read(workspace(), members, memory, [one]));
    expect(statusIn).toEqual([one.info.path]);
    expect(ran.length).toBeLessThanOrEqual(8);
    expect(result).toEqual(await fresh(workspace(), members));
    expect(result[3]!.ahead).toBe(2);
    expect(result[5]!.otherAhead).toBe(13);
  }, 60_000);

  it('una lettura intera esegue git status una volta per cartella, e ciò che è in comune una volta per repository', async () => {
    const { members } = await family(4);
    const { ran, statusIn } = await during(() => fresh(workspace(), members));
    expect(statusIn.sort()).toEqual(members.map((m) => m.info.path).sort());
    expect(ran.filter((name) => name === 'remote' || name === 'for-each-ref').sort()).toEqual(['for-each-ref', 'remote']);
  });

  it('ciò che cambia solo nei riferimenti arriva a tutti senza rileggere i loro file', async () => {
    const { repo, members } = await family(3);
    const memory = new StatusMemory();
    const ws = workspace();
    await read(ws, members, memory);
    const [main, one, two] = members as [Member, Member, Member, Member];
    const steps: [string, () => void, (lines: RepoStatus[]) => unknown, unknown][] = [
      ['un push', () => { one.git('push', '-q'); }, (l) => [l[1]!.ahead, l[0]!.otherAhead], [0, 2]],
      ['un branch nuovo da inviare', () => { main.git('branch', '-q', 'feature/S3-9', 'feature/S3-2'); main.git('branch', '-q', '-u', 'origin/feature/S3-2', 'feature/S3-9'); }, (l) => l[0]!.otherAhead, 3],
      ['commit altrui scaricati', () => { const sha = repo.git('commit-tree', '-p', 'origin/feature/S3-1', '-m', 'altrui', 'origin/feature/S3-1^{tree}').trim(); repo.git('update-ref', 'refs/remotes/origin/feature/S3-1', sha); }, (l) => l[1]!.behind, 1],
      ['upstream tolto', () => { two.git('branch', '-q', '--unset-upstream'); }, (l) => [l[2]!.upstream, l[2]!.ahead], [null, 0]],
      ['branch remoto sparito', () => { repo.git('update-ref', '-d', 'refs/remotes/origin/feature/S3-1'); }, (l) => [l[1]!.upstream, l[1]!.behind], ['origin/feature/S3-1', 0]],
      ['uno stash', () => { writeFileSync(join(main.info.path, 'a.txt'), 'x'); main.git('add', '-A'); main.git('stash', 'push', '-q'); writeFileSync(join(main.info.path, 'a.txt'), 'y'); main.git('add', '-A'); main.git('stash', 'push', '-q'); }, (l) => l.map((x) => x.stash), [2, 2, 2, 2]],
      ['lo stash tolto', () => { main.git('stash', 'clear'); }, (l) => l.map((x) => x.stash), [0, 0, 0, 0]],
      ['il remoto tolto', () => { main.git('remote', 'remove', 'origin'); }, (l) => l.map((x) => x.hasRemote), [false, false, false, false]],
    ];
    for (const [name, act, see, expected] of steps) {
      act();
      const { result, statusIn } = await during(() => read(ws, members, memory, []));
      expect([name, statusIn]).toEqual([name, []]);
      expect([name, see(result)]).toEqual([name, expected]);
      expect([name, result]).toEqual([name, await fresh(ws, members)]);
    }
  }, 60_000);

  it('un branch che segue quello di integrazione, come i worktree nati da origin/develop, non ha nulla da inviare né da ricevere lì', async () => {
    const { repo, members } = await family(1);
    const path = join(repo.path, '..', 'agente');
    repo.git('worktree', 'add', '-q', '-b', 'feature/S3-7-agente', path, 'origin/develop');
    expect(repo.git('-C', path, 'rev-parse', '--abbrev-ref', '@{upstream}').trim()).toBe('origin/develop');
    const agent: Member = { info: { id: await repoId(path), name: 'agente', folder: '.', path, main: members[0]!.info.id, favorite: false }, git: (...args) => repo.git('-C', path, ...args), commit: () => {} };
    for (const n of [1, 2]) { writeFileSync(join(path, `a${n}.txt`), 'x'); agent.git('add', '-A'); agent.git('commit', '-q', '-m', `agente ${n}`); }
    const sha = repo.git('commit-tree', '-p', 'origin/develop', '-m', 'altrui', 'origin/develop^{tree}').trim();
    repo.git('update-ref', 'refs/remotes/origin/develop', sha);
    const all = [...members, agent];
    const [main, , mine] = await fresh(workspace(), all);
    expect([mine!.upstream, mine!.ahead, mine!.behind]).toEqual([null, 0, 0]);
    // develop invece lo segue davvero.
    expect([main!.upstream, main!.ahead, main!.behind]).toEqual(['origin/develop', 0, 1]);
    // Con un'altra integrazione develop resta protetto; un branch remoto qualunque con un altro nome è invece quello dove si invia.
    repo.git('push', '-q', 'origin', 'develop:refs/heads/trunk', 'develop:refs/heads/feature/altro-nome');
    const trunk = workspace({ integration: { [repo.path]: 'refs/remotes/origin/trunk' } });
    for (const [followed, expected] of [['origin/develop', [null, 0, 0]], ['origin/trunk', [null, 0, 0]], ['origin/feature/altro-nome', ['origin/feature/altro-nome', 2, 0]]] as const) {
      agent.git('branch', '-q', '-u', followed);
      const line = (await fresh(trunk, all))[2]!;
      expect([followed, line.upstream, line.ahead, line.behind]).toEqual([followed, ...expected]);
    }
  });

  it('se il branch in uso è stato spostato da fuori, di quel worktree si rileggono anche i file', async () => {
    const { repo, members } = await family(3);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    repo.git('update-ref', 'refs/heads/feature/S3-2', 'develop');
    const { result, statusIn } = await during(() => read(workspace(), members, memory, []));
    expect(statusIn).toEqual([members[2]!.info.path]);
    expect(result[2]!.files.length).toBe(1);
    expect(result).toEqual(await fresh(workspace(), members));
    repo.git('update-ref', '-d', 'refs/heads/feature/S3-3');
    expect(await read(workspace(), members, memory, [])).toEqual(await fresh(workspace(), members));
  });

  it('un cambiamento segnalato si rilegge anche se chi chiede non lo sa, e così chi non si è mai letto', async () => {
    const { members } = await family(2);
    const memory = new StatusMemory();
    await read(workspace(), members.slice(0, 2), memory);
    writeFileSync(join(members[1]!.info.path, 'nuovo.txt'), 'x');
    memory.touch([members[1]!.info.id]);
    const { result, statusIn } = await during(() => read(workspace(), members, memory, []));
    expect(statusIn.sort()).toEqual([members[1]!.info.path, members[2]!.info.path].sort());
    expect(result[1]!.files.map((f) => f.path)).toEqual(['nuovo.txt']);
  });

  it('durante una lettura dei file un\'altra non usa quelli di prima', async () => {
    const { members } = await family(1);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    const original = vi.mocked(git).getMockImplementation()!;
    let release = () => {};
    const gate = new Promise<void>((ok) => { release = ok; });
    let held = false;
    vi.mocked(git).mockImplementation((async (cwd: string, args: string[], opts?: never) => {
      const out = await original(cwd, args, opts);
      if (args.includes('status') && !held) { held = true; await gate; }
      return out;
    }) as typeof git);
    try {
      writeFileSync(join(members[1]!.info.path, 'nuovo.txt'), 'x');
      const slow = read(workspace(), members, memory, [members[1]!]);
      await vi.waitFor(() => expect(held).toBe(true));
      // La risposta di questa arriva prima, e vale più di quella lenta: deve vedere le stesse cose.
      expect((await read(workspace(), members, memory, []))[1]!.files.length).toBe(1);
      release();
      await slow;
    } finally { vi.mocked(git).mockImplementation(original); }
  });

  it('il branch di integrazione scelto per un worktree vale solo per lui', async () => {
    const { repo, members } = await family(2);
    repo.git('push', '-q', 'origin', 'develop:refs/heads/rilascio');
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    const ws = workspace({ integration: { [members[1]!.info.path]: 'refs/remotes/origin/rilascio' } });
    const result = await read(ws, members, memory, []);
    expect(result.map((l) => l.integration)).toEqual(['refs/remotes/origin/develop', 'refs/remotes/origin/rilascio', 'refs/remotes/origin/develop']);
    expect(result).toEqual(await fresh(ws, members));
  });

  it('la data dell\'ultimo fetch è la stessa per tutti, anche se fatto in un worktree', async () => {
    const { members } = await family(2);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    members[2]!.git('fetch', '-q');
    const dates = (await read(workspace(), members, memory, [])).map((l) => l.lastFetch);
    expect(dates[0]).toBeGreaterThan(Date.now() - 60_000);
    expect(new Set(dates).size).toBe(1);
  });

  it('un altro worktree nella stessa cartella non eredita nulla da quello di prima', async () => {
    const { repo, members } = await family(1);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    const path = members[1]!.info.path;
    repo.git('worktree', 'move', path, `${path}-spostato`);
    // Il branch di prima c'è ancora, allo stesso commit: solo la cartella git dice che è un altro worktree.
    repo.git('worktree', 'add', '-q', '-b', 'feature/S3-99', path, 'develop');
    const result = await read(workspace(), members, memory, []);
    expect(result[1]!.branch).toBe('feature/S3-99');
    expect(result).toEqual(await fresh(workspace(), members));
    // Anche tolto e rifatto, quando git riusa lo stesso nome per la sua cartella.
    repo.git('worktree', 'remove', '--force', path);
    repo.git('worktree', 'add', '-q', path, 'develop', '--detach');
    expect((await read(workspace(), members, memory, []))[1]!.branch).toBeNull();
  });

  it('si riconosce senza git chi è cambiato dopo l\'ultima lettura, anche se l\'avviso si è perso', async () => {
    const { members } = await family(2);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    const [main, one, two] = members as [Member, Member, Member];
    const missed = async () => { const { result, ran } = await during(() => missedChanges(memory)); expect(ran).toEqual([]); return result; };
    expect(await missed()).toEqual(new Map());
    writeFileSync(join(one.info.path, 'nuovo.txt'), 'x');
    one.git('add', '-A');
    two.git('switch', '-q', '--detach');
    // Gli altri hanno in comune i riferimenti, che possono essere cambiati con loro.
    expect(await missed()).toEqual(new Map([[main.info.id, 'shared'], [one.info.id, 'refs'], [two.info.id, 'refs']]));
    await read(workspace(), members, memory);
    expect(await missed()).toEqual(new Map());
    rmSync(one.info.path, { recursive: true });
    expect(await missed()).toEqual(new Map());
  });

  describe('un riferimento che sparisce durante la lettura', () => {
    /** Esegue act appena prima del primo comando che soddisfa when. */
    async function before<T>(when: (args: string[]) => boolean, act: () => void, work: () => Promise<T>): Promise<T> {
      const original = vi.mocked(git).getMockImplementation()!;
      let once = false;
      vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => {
        if (!once && when(args)) { once = true; act(); }
        return original(cwd, args, opts);
      }) as typeof git);
      try { const result = await work(); expect(once).toBe(true); return result; } finally { vi.mocked(git).mockImplementation(original); }
    }

    it('lo stash: ce ne sono zero', async () => {
      const { members } = await family(2);
      writeFileSync(join(members[0]!.info.path, 'a.txt'), 'x');
      members[0]!.git('add', '-A');
      members[0]!.git('stash', 'push', '-q');
      const lines = await before((args) => args.includes('--walk-reflogs'), () => members[0]!.git('stash', 'pop', '-q'), () => fresh(workspace(), members));
      expect(lines.map((l) => [l.error, l.stash])).toEqual([[undefined, 0], [undefined, 0], [undefined, 0]]);
    });

    it('il branch di integrazione: si rilegge, e si rilegge una volta per tutti', async () => {
      const { repo, members } = await family(4);
      repo.git('branch', '-q', '--unset-upstream', 'develop');
      const { result, ran } = await during(() => before((args) => args.includes('--left-right'), () => repo.git('update-ref', '-d', 'refs/remotes/origin/develop'), () => fresh(workspace(), members)));
      expect(result.map((l) => l.error)).toEqual(members.map(() => undefined));
      expect(result).toEqual(await fresh(workspace(), members));
      expect(ran.filter((name) => name === 'remote').length).toBe(2);
    });

    it('se non si legge neanche la seconda volta è un errore', async () => {
      const { members } = await family(1);
      const original = vi.mocked(git).getMockImplementation()!;
      let tries = 0;
      vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => (args[0] === 'remote' ? (tries++, Promise.reject(new Error('guasto'))) : original(cwd, args, opts))) as typeof git);
      try { expect((await fresh(workspace(), members)).map((l) => l.error !== undefined)).toEqual([true, true]); } finally { vi.mocked(git).mockImplementation(original); }
      expect(tries).toBeLessThanOrEqual(3);
    });
  });

  it('una cartella sparita dà errore e non nasconde le altre, e non si usa ciò che se ne sapeva', async () => {
    const { members } = await family(2);
    const memory = new StatusMemory();
    await read(workspace(), members, memory);
    rmSync(members[1]!.info.path, { recursive: true });
    const lines = await read(workspace(), members, memory, []);
    expect(lines.map((l) => l.error !== undefined)).toEqual([false, true, false]);
  });
});

it('di una cartella che non esiste più lo si sa, e non si confonde con un altro errore', async () => {
  const [gone, broken] = [await makeRepo(), await makeRepo()];
  rmSync(gone.path, { recursive: true, force: true });
  rmSync(join(broken.path, '.git'), { recursive: true, force: true });
  const infos = await Promise.all([gone, broken].map(async ({ path }): Promise<RepoInfo> => ({ id: await repoId(path), name: 'x', folder: '', path, main: null, favorite: false })));
  const lines: RepoStatus[] = [];
  await readStatuses(workspace(), { full: infos, shared: [] }, new StatusMemory(), (line) => lines.push(line));
  const of = (n: number) => { const line = lines.find((l) => l.id === infos[n]!.id)!; return [line.error, line.missing]; };
  expect([of(0), of(1)]).toEqual([['La cartella del repository non esiste più', true], ['Impossibile leggere lo stato del repository', undefined]]);
});
