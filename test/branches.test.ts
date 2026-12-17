import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BranchInfo, RepoStatus, Workspace } from '../shared/api';
import { completeStatus, integrationRef, isProtected, readBranches } from '../server/git/branches';
import { git } from '../server/git/run';
import { removeLeftovers } from '../server/git/scratch';
import { configDir } from '../server/workspace/config';
import { repoId } from '../server/workspace/discover';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

vi.mock('../server/git/run', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/git/run')>();
  return { ...original, git: vi.fn(original.git) };
});

beforeAll(async () => { await makeRepo(); }); // prepara l'ambiente isolato
afterAll(() => cleanupFixtures());

function workspace(over: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'prova', roots: [], excluded: [], extra: [], order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

const develop = (format?: string) => makeRepo({ remote: true, branch: 'develop', format });
const head = (r: TestRepo, ref = 'HEAD') => r.git('rev-parse', ref).trim();

async function branch(r: TestRepo, name: string, ws = workspace()): Promise<BranchInfo> {
  const found = (await readBranches(r.path, ws)).find((b) => b.ref === `refs/heads/${name}`);
  if (!found) throw new Error(`branch ${name} non trovato`);
  return found;
}

// Un branch di lavoro con i commit dati, lasciando il repository su develop.
function work(r: TestRepo, name: string, commits: number, from = 'develop') {
  r.git('switch', '-c', name, from);
  for (let i = 0; i < commits; i++) r.commit(`${name} ${i}`);
}

describe('integrationRef', () => {
  it('preferisce la scelta manuale se il riferimento esiste', async () => {
    const r = await develop();
    r.git('push', 'origin', 'develop:release');
    r.git('fetch');
    expect(await integrationRef(r.path, workspace({ integration: { [r.path]: 'refs/remotes/origin/release' } }))).toBe('refs/remotes/origin/release');
  });
  it('ignora una scelta manuale che non esiste più', async () => {
    const r = await develop();
    expect(await integrationRef(r.path, workspace({ integration: { [r.path]: 'refs/remotes/origin/sparito' } }))).toBe('refs/remotes/origin/develop');
  });
  it('usa origin/develop', async () => {
    expect(await integrationRef((await develop()).path, workspace())).toBe('refs/remotes/origin/develop');
  });
  it('altrimenti segue origin/HEAD', async () => {
    const r = await makeRepo({ remote: true, branch: 'main' });
    r.git('remote', 'set-head', 'origin', 'main');
    expect(await integrationRef(r.path, workspace())).toBe('refs/remotes/origin/main');
  });
  it('senza nulla di tutto ciò dà null', async () => {
    expect(await integrationRef((await makeRepo({ remote: true })).path, workspace())).toBeNull();
    expect(await integrationRef((await makeRepo()).path, workspace())).toBeNull();
  });
});

describe('isProtected', () => {
  it('protegge integrazione, develop, master e main con qualunque forma del nome', () => {
    const integration = 'refs/remotes/origin/release/2';
    expect(isProtected('refs/remotes/origin/release/2', integration)).toBe(true);
    expect(isProtected('refs/heads/release/2', integration)).toBe(true);
    for (const name of ['develop', 'master', 'main']) {
      expect(isProtected(`refs/heads/${name}`, null)).toBe(true);
      expect(isProtected(`refs/remotes/origin/${name}`, null)).toBe(true);
      expect(isProtected(name, null)).toBe(true);
    }
    expect(isProtected('refs/heads/feature/S3-1', integration)).toBe(false);
    expect(isProtected('refs/heads/develop2', null)).toBe(false);
  });
});

describe('stato dei branch', () => {
  it('mai inviato e senza commit propri è new', async () => {
    const r = await develop();
    work(r, 'feature/n', 0);
    expect(await branch(r, 'feature/n')).toMatchObject({ state: 'new', upstream: null, missing: 0, late: 0 });
  });
  it('mai inviato con un commit è unpublished', async () => {
    const r = await develop();
    work(r, 'feature/u', 1);
    expect(await branch(r, 'feature/u')).toMatchObject({ state: 'unpublished', missing: 1 });
  });
  it('seguire il branch di integrazione con un altro nome non vuol dire essere inviato', async () => {
    const r = await develop();
    r.git('switch', '-c', 'feature/x', 'origin/develop');
    r.commit('uno');
    expect(r.git('rev-parse', '--abbrev-ref', 'feature/x@{upstream}').trim()).toBe('origin/develop');
    expect(await branch(r, 'feature/x')).toMatchObject({ state: 'unpublished', upstream: null, ahead: 0, behind: 0 });
  });
  it('un commit avanti e uno indietro è diverged', async () => {
    const r = await develop();
    work(r, 'feature/d', 1);
    r.git('push', '-u', 'origin', 'feature/d');
    r.commit('due');
    r.git('push');
    r.git('reset', '--hard', 'HEAD~1');
    r.commit('tre');
    expect(await branch(r, 'feature/d')).toMatchObject({ state: 'diverged', ahead: 1, behind: 1 });
  });
  it('due commit avanti è ahead', async () => {
    const r = await develop();
    work(r, 'feature/a', 1);
    r.git('push', '-u', 'origin', 'feature/a');
    r.commit('due'); r.commit('tre');
    expect(await branch(r, 'feature/a')).toMatchObject({ state: 'ahead', ahead: 2, behind: 0 });
  });
  it('un commit indietro è behind', async () => {
    const r = await develop();
    work(r, 'feature/b', 2);
    r.git('push', '-u', 'origin', 'feature/b');
    r.git('reset', '--hard', 'HEAD~1');
    expect(await branch(r, 'feature/b')).toMatchObject({ state: 'behind', ahead: 0, behind: 1 });
  });
  it('inviato e poi portato in develop con merge è done', async () => {
    const r = await develop();
    work(r, 'feature/m', 1);
    r.git('push', '-u', 'origin', 'feature/m');
    r.git('switch', 'develop');
    r.git('merge', '--no-ff', '-m', 'merge', 'feature/m');
    r.git('push', 'origin', 'develop');
    expect(await branch(r, 'feature/m')).toMatchObject({ state: 'done', missing: 0 });
  });
  it('inviato e poi portato in develop con cherry-pick (hash diverso) è done', async () => {
    const r = await develop();
    work(r, 'feature/c', 1);
    const sha = head(r);
    r.git('push', '-u', 'origin', 'feature/c');
    r.git('switch', 'develop');
    r.commit('altro');
    r.git('cherry-pick', sha);
    r.git('push', 'origin', 'develop');
    expect(head(r)).not.toBe(sha);
    expect(await branch(r, 'feature/c')).toMatchObject({ state: 'done', missing: 0 });
  });
  it('remoto eliminato con commit assenti da develop è check', async () => {
    const r = await develop();
    work(r, 'feature/k', 1);
    r.git('push', '-u', 'origin', 'feature/k');
    r.git('push', 'origin', '--delete', 'feature/k');
    r.git('fetch', '--prune');
    expect(await branch(r, 'feature/k')).toMatchObject({ state: 'check', gone: true, ahead: 0, behind: 0, missing: 1, hint: null });
  });
  it('uno squash con il nome del branch nel messaggio dà come hint il commit di squash', async () => {
    const r = await develop();
    work(r, 'feature/S3-5-q', 2);
    r.git('push', '-u', 'origin', 'feature/S3-5-q');
    r.git('switch', 'develop');
    r.git('merge', '--squash', 'feature/S3-5-q');
    r.git('commit', '-m', 'Merged in feature/S3-5-q (pull request #1)');
    const squash = head(r);
    r.commit('dopo');
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', '--delete', 'feature/S3-5-q');
    r.git('fetch', '--prune');
    expect(await branch(r, 'feature/S3-5-q')).toMatchObject({ state: 'check', hint: squash });
  });
  it('senza il nome nel messaggio l\'hint è il primo commit con lo stesso titolo dell\'ultimo mancante', async () => {
    const r = await develop();
    r.git('switch', '-c', 'feature/z', 'develop');
    r.commit('prepara la cache');
    r.commit('aggiunge la cache');
    r.git('push', '-u', 'origin', 'feature/z');
    r.git('switch', 'develop');
    r.commit('altro lavoro');
    r.git('merge', '--squash', 'feature/z');
    r.git('commit', '-m', 'aggiunge la cache');
    const squash = head(r);
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', '--delete', 'feature/z');
    r.git('fetch', '--prune');
    expect(await branch(r, 'feature/z')).toMatchObject({ state: 'check', hint: squash });
  });
  it('lo stesso contenuto con un titolo diverso non è un hint', async () => {
    const r = await develop();
    work(r, 'feature/y', 2);
    r.git('push', '-u', 'origin', 'feature/y');
    r.git('switch', 'develop');
    r.git('merge', '--squash', 'feature/y');
    r.git('commit', '-m', 'titolo diverso');
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', '--delete', 'feature/y');
    r.git('fetch', '--prune');
    expect(await branch(r, 'feature/y')).toMatchObject({ state: 'check', hint: null });
  });
  it('il nome del branch nel messaggio non può essere solo l\'inizio di un nome più lungo', async () => {
    const r = await develop();
    work(r, 'feature/S3-1', 1);
    r.git('push', '-u', 'origin', 'feature/S3-1');
    r.git('switch', 'develop');
    r.commit('Merged in feature/S3-12 (pull request #2)');
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', '--delete', 'feature/S3-1');
    r.git('fetch', '--prune');
    expect(await branch(r, 'feature/S3-1')).toMatchObject({ state: 'check', hint: null });
  });
  it('l\'hint in cache non sopravvive a una rinomina del branch', async () => {
    const r = await develop();
    work(r, 'feature/S3-8-old', 1);
    r.git('push', '-u', 'origin', 'feature/S3-8-old');
    r.git('switch', 'develop');
    r.commit('Merged in feature/S3-8-new (pull request #3)');
    const found = head(r);
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', '--delete', 'feature/S3-8-old');
    r.git('fetch', '--prune');
    expect((await branch(r, 'feature/S3-8-old')).hint).toBeNull();
    r.git('branch', '-m', 'feature/S3-8-old', 'feature/S3-8-new');
    expect(await branch(r, 'feature/S3-8-new')).toMatchObject({ state: 'check', hint: found });
  });
  it('un check segnato concluso è done e torna check se il branch si muove', async () => {
    const r = await develop();
    work(r, 'feature/w', 1);
    r.git('push', '-u', 'origin', 'feature/w');
    r.git('push', 'origin', '--delete', 'feature/w');
    r.git('fetch', '--prune');
    const ws = workspace({ done: { [r.path]: { 'refs/heads/feature/w': head(r) } } });
    expect((await branch(r, 'feature/w', ws)).state).toBe('done');
    r.commit('si muove');
    expect((await branch(r, 'feature/w', ws)).state).toBe('check');
  });
  it('allineato al remoto con commit non in develop è pushed', async () => {
    const r = await develop();
    work(r, 'feature/p', 1);
    r.git('push', '-u', 'origin', 'feature/p');
    expect(await branch(r, 'feature/p')).toMatchObject({ state: 'pushed', missing: 1 });
  });
  it('conta i commit di integrazione che mancano al branch', async () => {
    const r = await develop();
    work(r, 'feature/l', 1);
    r.git('push', '-u', 'origin', 'feature/l');
    r.git('switch', 'develop');
    r.commit('nuovo in develop');
    r.git('push', 'origin', 'develop');
    expect(await branch(r, 'feature/l')).toMatchObject({ late: 1, missing: 1 });
  });
  it('la copia locale del branch di integrazione dipende solo da avanti e indietro', async () => {
    const r = await develop();
    expect(await branch(r, 'develop')).toMatchObject({ state: 'pushed', missing: 0, late: 0, upstream: 'refs/remotes/origin/develop' });
    r.commit('locale');
    expect(await branch(r, 'develop')).toMatchObject({ state: 'ahead', ahead: 1, missing: 0, late: 0 });
  });
  it('senza branch di integrazione missing e late sono null e non esistono done e check', async () => {
    const r = await makeRepo({ remote: true });
    r.git('switch', '-c', 'feature/g');
    r.commit('uno');
    expect(await branch(r, 'feature/g')).toMatchObject({ state: 'unpublished', missing: null, late: null });
    r.git('push', '-u', 'origin', 'feature/g');
    expect((await branch(r, 'feature/g')).state).toBe('pushed');
    // Senza fetch: un fetch di git recente crea origin/HEAD e darebbe un branch di integrazione.
    r.git('push', 'origin', '--delete', 'feature/g');
    r.git('update-ref', '-d', 'refs/remotes/origin/feature/g');
    expect(await branch(r, 'feature/g')).toMatchObject({ state: 'pushed', gone: true });
  });
  it('indica il worktree in cui il branch è aperto', async () => {
    const r = await develop();
    work(r, 'feature/t', 1);
    r.git('switch', 'develop');
    const linked = join(r.path, '..', 'linked');
    r.git('worktree', 'add', linked, 'feature/t');
    const list = await readBranches(r.path, workspace());
    expect(list.find((b) => b.ref === 'refs/heads/develop')!.worktree).toBe(r.path);
    expect(list.find((b) => b.ref === 'refs/heads/feature/t')!.worktree).toBe(join(r.path, '..', 'linked'));
    work(r, 'feature/libero', 0);
    r.git('switch', 'develop');
    expect((await readBranches(r.path, workspace())).find((b) => b.ref === 'refs/heads/feature/libero')!.worktree).toBeNull();
  });
  it('senza l\'atomo ahead-behind (git precedente alla 2.41) conta un branch alla volta', async () => {
    const r = await develop();
    work(r, 'feature/f', 2);
    r.git('switch', 'develop');
    r.commit('avanti');
    r.git('push', 'origin', 'develop');
    const expected = await branch(r, 'feature/f');
    const original = vi.mocked(git).getMockImplementation()!;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) =>
      args.some((a) => a.includes('ahead-behind')) ? Promise.reject(new Error('atomo sconosciuto')) : original(cwd, args, opts)) as typeof git);
    try {
      expect(await branch(r, 'feature/f')).toEqual(expected);
      expect(expected).toMatchObject({ missing: 2, late: 1 });
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
  });
  it('elenca solo i branch locali', async () => {
    const r = await develop();
    work(r, 'feature/s', 1);
    r.git('push', '-u', 'origin', 'feature/s');
    r.git('tag', 'v1');
    expect((await readBranches(r.path, workspace())).map((b) => b.ref).sort()).toEqual(['refs/heads/develop', 'refs/heads/feature/s']);
  });
});

describe('lavoro presente solo in un merge', () => {
  function pushed(r: TestRepo, name: string) {
    work(r, name, 1);
    r.git('push', '-u', 'origin', name);
  }
  it('develop riportato nel branch con modifiche proprie nel merge non è done', async () => {
    const r = await develop();
    pushed(r, 'feature/mm');
    r.git('switch', 'develop');
    r.git('merge', '--no-ff', '-m', 'merge', 'feature/mm');
    r.commit('altro in develop');
    r.git('push', 'origin', 'develop');
    r.git('switch', 'feature/mm');
    r.git('merge', '--no-commit', '--no-ff', 'develop');
    r.write('solo-nel-merge.txt', 'lavoro mio\n');
    r.git('add', '-A');
    r.git('commit', '-m', 'merge di develop con extra');
    r.git('push');
    r.git('switch', 'develop');
    expect(await branch(r, 'feature/mm')).toMatchObject({ state: 'pushed', missing: 1 });
  });
  it('un merge con una risoluzione propria conta anche se il commit semplice è in develop', async () => {
    const r = await develop();
    pushed(r, 'feature/mr');
    const sha = head(r);
    r.git('switch', 'develop');
    r.commit('altro in develop');
    r.git('push', 'origin', 'develop');
    r.git('switch', 'feature/mr');
    r.git('merge', '--no-commit', '--no-ff', 'develop');
    r.write('risoluzione.txt', 'mia\n');
    r.git('add', '-A');
    r.git('commit', '-m', 'merge con risoluzione');
    r.git('push');
    r.git('switch', 'develop');
    r.git('cherry-pick', sha);
    r.git('push', 'origin', 'develop');
    expect(await branch(r, 'feature/mr')).toMatchObject({ state: 'pushed', missing: 1 });
  });
  it('un merge pulito di develop non conta e il branch è done', async () => {
    const r = await develop();
    pushed(r, 'feature/mc');
    r.git('switch', 'develop');
    r.git('merge', '--no-ff', '-m', 'merge', 'feature/mc');
    r.commit('altro in develop');
    r.git('push', 'origin', 'develop');
    r.git('switch', 'feature/mc');
    r.git('merge', '--no-ff', '-m', 'merge pulito', 'develop');
    r.git('push');
    r.git('switch', 'develop');
    expect(await branch(r, 'feature/mc')).toMatchObject({ state: 'done', missing: 0 });
  });
});

describe('upstream e scelte salvate', () => {
  it.each([0, 1])('un branch creato da origin/main con %i commit non risulta inviato', async (commits) => {
    const r = await develop();
    r.git('push', 'origin', 'develop:main');
    r.git('fetch');
    r.git('switch', '-c', 'hotfix/S3-7', 'origin/main');
    for (let i = 0; i < commits; i++) r.commit('fix');
    expect(await branch(r, 'hotfix/S3-7')).toMatchObject({ upstream: null, gone: false, state: commits ? 'unpublished' : 'new' });
  });
  it.each([0, 1])('un branch con upstream locale (%i commit) non risulta inviato', async (commits) => {
    const r = await develop();
    r.git('switch', '-c', 'feature/l', '--track', 'develop');
    for (let i = 0; i < commits; i++) r.commit('uno');
    expect(await branch(r, 'feature/l')).toMatchObject({ upstream: null, state: commits ? 'unpublished' : 'new' });
  });
  it('un branch protetto con lo stesso nome del suo remoto resta tracciato', async () => {
    const r = await makeRepo({ remote: true });
    expect(await branch(r, 'main')).toMatchObject({ upstream: 'refs/remotes/origin/main', state: 'pushed' });
  });
  it('la copia locale di integrazione senza upstream confronta con l\'integrazione', async () => {
    const r = await develop();
    r.git('branch', '--unset-upstream', 'develop');
    expect((await branch(r, 'develop')).state).toBe('pushed');
    r.commit('non inviato');
    expect(await branch(r, 'develop')).toMatchObject({ state: 'ahead', ahead: 1, upstream: null });
  });
  it('le scelte salvate sotto il repository principale valgono per i suoi worktree', async () => {
    const r = await develop();
    r.git('push', 'origin', 'develop:release');
    r.git('fetch');
    work(r, 'feature/wk', 1);
    r.git('push', '-u', 'origin', 'feature/wk');
    r.git('push', 'origin', '--delete', 'feature/wk');
    r.git('fetch', '--prune');
    const sha = head(r);
    r.git('switch', 'develop');
    const linked = join(r.path, '..', 'wt-scelte');
    r.git('worktree', 'add', linked, '--detach');
    const ws = workspace({ integration: { [r.path]: 'refs/remotes/origin/release' }, done: { [r.path]: { 'refs/heads/feature/wk': sha } } });
    expect(await integrationRef(linked, ws)).toBe('refs/remotes/origin/release');
    expect((await readBranches(linked, ws)).find((b) => b.ref === 'refs/heads/feature/wk')!.state).toBe('done');
    expect((await readBranches(linked, workspace())).find((b) => b.ref === 'refs/heads/feature/wk')!.state).toBe('check');
  });
});

describe('letture durante modifiche', () => {
  it('un riferimento che si muove durante la lettura non fa salvare un risultato sbagliato', async () => {
    const r = await develop();
    work(r, 'feature/race', 1);
    const old = head(r);
    const original = vi.mocked(git).getMockImplementation()!;
    let moved = false;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => {
      if (args.includes('--cherry-mark') && !moved) { moved = true; r.commit('si muove durante git cherry'); }
      return original(cwd, args, opts);
    }) as typeof git);
    try {
      expect(await branch(r, 'feature/race')).toMatchObject({ sha: old, missing: 1 });
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
    expect(moved).toBe(true);
    expect(await branch(r, 'feature/race')).toMatchObject({ sha: head(r), missing: 2 });
    const entries = JSON.parse(readFileSync(join(configDir(), 'missing.json'), 'utf8')).entries as Record<string, { m: number }>;
    const integration = r.git('rev-parse', 'origin/develop').trim();
    expect(entries[`${integration}:${old}`]!.m).toBe(1);
    expect(entries[`${integration}:${head(r)}`]!.m).toBe(2);
  });
  it('un riferimento mosso tra la lettura e il conteggio si conta sul suo hash', async () => {
    const r = await develop();
    work(r, 'feature/a', 1);
    work(r, 'feature/b', 2, 'feature/a');
    const old = head(r);
    r.git('switch', 'develop');
    const original = vi.mocked(git).getMockImplementation()!;
    let moved = false;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => {
      if (args[0] === 'for-each-ref' && args.some((a) => a.includes('ahead-behind')) && !moved) { moved = true; r.git('branch', '-f', 'feature/b', 'develop'); }
      return original(cwd, args, opts);
    }) as typeof git);
    try {
      expect(await branch(r, 'feature/b')).toMatchObject({ sha: old, missing: 3, late: 0 });
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
    expect(moved).toBe(true);
  });
  it('un controllo dei merge che fallisce non si conserva in cache', async () => {
    const r = await develop();
    work(r, 'feature/fm', 1);
    r.git('push', '-u', 'origin', 'feature/fm');
    r.git('switch', 'develop');
    r.git('merge', '--no-ff', '-m', 'merge', 'feature/fm');
    r.commit('altro');
    r.git('push', 'origin', 'develop');
    r.git('switch', 'feature/fm');
    r.git('merge', '--no-ff', '-m', 'merge pulito', 'develop');
    r.git('push');
    const original = vi.mocked(git).getMockImplementation()!;
    vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) =>
      args.includes('show') && args.includes('--remerge-diff') ? Promise.reject(new Error('guasto')) : original(cwd, args, opts)) as typeof git);
    try {
      expect((await branch(r, 'feature/fm')).missing).toBe(1); // nel dubbio non si conclude 0
    } finally {
      vi.mocked(git).mockImplementation(original);
    }
    expect((await branch(r, 'feature/fm')).missing).toBe(0);
  });
  describe('controllo di molti merge', () => {
    /** feature/lunga contiene tutti i merge di feature/corta, più uno; "con" è l'unico che porta contenuto proprio. */
    async function manyMerges() {
      const r = await develop();
      const merge = (n: number, own = false) => {
        r.git('switch', 'develop');
        r.commit(`develop ${n}`);
        r.git('push', 'origin', 'develop');
        r.git('switch', '-');
        r.git('merge', '--no-commit', '--no-ff', 'develop');
        if (own) { r.write('solo-nel-merge.txt', 'lavoro mio\n'); r.git('add', '-A'); }
        r.git('commit', '-m', `merge ${n}`);
        return head(r);
      };
      work(r, 'feature/corta', 1);
      const [clean, own] = [merge(1), merge(2, true)];
      r.git('switch', '-c', 'feature/lunga');
      return { r, clean, own, last: merge(3) };
    }
    const asked = () => vi.mocked(git).mock.calls.filter(([, args]) => args.includes('show') && args.includes('--remerge-diff')).map(([, , opts]) => opts?.input?.trim().split('\n') ?? []);

    it('un merge si guarda una volta sola, anche se è in più branch, e più merge stanno in un processo', async () => {
      const { r, clean, own, last } = await manyMerges();
      vi.mocked(git).mockClear();
      const found = await readBranches(r.path, workspace());
      expect(asked().flat().sort()).toEqual([clean, own, last].sort());
      expect(asked().length).toBeLessThanOrEqual(2);
      // Il commit del branch e il merge con contenuto proprio.
      expect(found.filter((b) => b.ref !== 'refs/heads/develop').map((b) => b.missing)).toEqual([2, 2]);
    });
    it('uno che non si riesce a controllare conta come lavoro mancante, gli altri no', async () => {
      const { r, clean } = await manyMerges();
      const original = vi.mocked(git).getMockImplementation()!;
      vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: { input?: string }) =>
        args.includes('--remerge-diff') && opts?.input?.includes(clean) ? Promise.reject(new Error('guasto')) : original(cwd, args, opts)) as typeof git);
      try {
        expect((await branch(r, 'feature/lunga')).missing).toBe(3);
      } finally {
        vi.mocked(git).mockImplementation(original);
      }
      expect((await branch(r, 'feature/lunga')).missing).toBe(2);
    });
  });
  describe('una lettura non scrive nel repository', () => {
    const scratch = () => readdirSync(join(configDir(), 'letture'));

    /** Un branch con due merge: il primo risolto da .gitattributes, il secondo a mano. Con format il repository usa quegli hash. */
    async function withMerges(format = 'sha1') {
      const r = await develop(format);
      r.commit('base', { '.gitattributes': 'elenco.txt merge=union\n', 'elenco.txt': 'uno\n', 'a.txt': 'a\n' });
      r.git('push', 'origin', 'develop');
      r.git('switch', '-c', 'feature/m');
      r.commit('mio', { 'elenco.txt': 'uno\nmio\n', 'a.txt': 'mio\n' });
      r.git('push', '-u', 'origin', 'feature/m');
      const merge = (files: Record<string, string>) => { try { r.git('merge', '--no-ff', '-m', 'merge', 'develop'); } catch { for (const [name, text] of Object.entries(files)) r.write(name, text); r.git('add', '-A'); r.git('commit', '-m', 'merge risolto'); } };
      for (const [text, files] of [['suo\n', null], [null, { 'a.txt': 'suo\n' }]] as const) {
        r.git('switch', 'develop');
        r.commit('di develop', files ?? { 'elenco.txt': `uno\n${text}` });
        r.git('push', 'origin', 'develop');
        r.git('switch', 'feature/m');
        merge({ 'a.txt': 'risolto a mano\n' });
      }
      return r;
    }

    it.each(['sha1', 'sha256'])('neanche per un istante, nel formato %s: rifare un merge non tocca la cartella degli oggetti', async (format) => {
      const r = await withMerges(format);
      const wt = join(r.path, '..', 'wt');
      r.git('worktree', 'add', '--detach', wt);
      r.git('switch', 'develop');
      const objects = join(r.path, '.git', 'objects');
      for (const path of [r.path, wt]) {
        const before = statSync(objects).mtimeMs;
        // Uno dei due merge ha contenuto proprio, oltre al commit del branch.
        expect((await readBranches(path, workspace())).find((b) => b.ref === 'refs/heads/feature/m')!.missing).toBe(2);
        expect(statSync(objects).mtimeMs).toBe(before);
        expect(scratch()).toEqual([]);
        rmSync(join(configDir(), 'missing.json'));
      }
    });

    it('anche in un clone superficiale o che prende gli oggetti da un altro', async () => {
      const r = await withMerges();
      for (const [name, ...options] of [['superficiale', '--depth=4', '--no-single-branch'], ['condiviso', '--shared']] as const) {
        const path = join(r.path, '..', name);
        r.git('clone', '-q', ...options, `file://${r.remote}`.slice(name === 'condiviso' ? 7 : 0), path);
        r.git('-C', path, 'switch', '-q', '-c', 'feature/m', 'origin/feature/m');
        // Il commit di merge c'è solo in locale: lo si porta qui.
        r.git('-C', path, 'fetch', '-q', r.path, 'feature/m');
        r.git('-C', path, 'reset', '-q', '--hard', 'FETCH_HEAD');
        const before = statSync(join(path, '.git', 'objects')).mtimeMs;
        expect([name, (await readBranches(path, workspace())).find((b) => b.ref === 'refs/heads/feature/m')!.missing]).toEqual([name, 2]);
        expect(statSync(join(path, '.git', 'objects')).mtimeMs).toBe(before);
        rmSync(join(configDir(), 'missing.json'));
      }
    });

    it('anche nei worktree di un repository bare, con gli oggetti presi da un percorso relativo', async () => {
      const r = await withMerges();
      const bare = join(r.path, '..', 'nudo.git');
      r.git('clone', '-q', '--bare', '--shared', r.path, bare);
      writeFileSync(join(bare, 'objects', 'info', 'alternates'), '../../work/.git/objects\n');
      r.git('-C', bare, 'config', 'remote.origin.url', r.remote!);
      r.git('-C', bare, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
      const path = join(r.path, '..', 'dal-nudo');
      r.git('-C', bare, 'worktree', 'add', '-q', path, 'feature/m');
      const before = statSync(join(bare, 'objects')).mtimeMs;
      expect((await readBranches(path, workspace())).find((b) => b.ref === 'refs/heads/feature/m')!.missing).toBe(2);
      expect(statSync(join(bare, 'objects')).mtimeMs).toBe(before);
      rmSync(join(configDir(), 'missing.json'));
    });

    it('se la lettura non riesce la cartella temporanea si toglie lo stesso, e ciò che lascia un server ucciso si toglie al prossimo avvio', async () => {
      const r = await withMerges();
      const original = vi.mocked(git).getMockImplementation()!;
      vi.mocked(git).mockImplementation(((cwd: string, args: string[], opts?: never) => (args.includes('--remerge-diff') ? Promise.reject(new Error('guasto')) : original(cwd, args, opts))) as typeof git);
      try { await readBranches(r.path, workspace()); } finally { vi.mocked(git).mockImplementation(original); }
      expect(scratch()).toEqual([]);
      const dir = join(configDir(), 'letture');
      for (const name of ['999999-resto', `${process.pid}-in-uso`, `${process.ppid}-di-un-altro`]) mkdirSync(join(dir, name, 'objects'), { recursive: true });
      await removeLeftovers();
      expect(scratch().sort()).toEqual([`${process.pid}-in-uso`, `${process.ppid}-di-un-altro`].sort());
      rmSync(dir, { recursive: true });
      await removeLeftovers();
    });
  });

  it('di un branch aperto in un worktree dice anche l\'id della cartella, che non dipende dal percorso con cui la si raggiunge', async () => {
    const r = await develop();
    const path = join(r.path, '..', 'wt');
    r.git('worktree', 'add', '-q', '-b', 'feature/w', path);
    const link = join(r.path, '..', 'collegamento');
    symlinkSync(path, link);
    expect(await branch(r, 'feature/w')).toMatchObject({ worktree: path, worktreeId: await repoId(link) });
    expect((await branch(r, 'develop')).worktreeId).toBe(await repoId(r.path));
    r.git('branch', 'feature/chiuso');
    expect(await branch(r, 'feature/chiuso')).not.toHaveProperty('worktreeId');
  });

  it('per l\'hint conta il merge più recente', async () => {
    const r = await develop();
    work(r, 'feature/hm', 1);
    r.git('push', '-u', 'origin', 'feature/hm');
    r.git('switch', 'develop');
    r.git('merge', '--no-ff', '-m', 'merge', 'feature/hm');
    r.commit('sviluppo uno');
    r.git('push', 'origin', 'develop');
    const mergeBack = (title: string, file: string) => {
      r.git('switch', 'feature/hm');
      r.git('merge', '--no-commit', '--no-ff', 'develop');
      r.write(file, 'extra\n');
      r.git('add', '-A');
      r.git('commit', '-m', title);
      r.git('switch', 'develop');
    };
    mergeBack('titolo vecchio', 'uno.txt');
    r.commit('sviluppo due');
    mergeBack('titolo recente', 'due.txt');
    r.git('push', 'origin', 'develop');
    r.git('push', 'origin', 'feature/hm');
    r.git('push', 'origin', '--delete', 'feature/hm');
    r.git('fetch', '--prune');
    r.commit('titolo recente');
    const found = head(r);
    r.git('push', 'origin', 'develop');
    expect(await branch(r, 'feature/hm')).toMatchObject({ state: 'check', hint: found });
  });
  it('un file di cache di un\'altra versione si ignora', async () => {
    const r = await develop();
    work(r, 'feature/ver', 1);
    const key = `${r.git('rev-parse', 'origin/develop').trim()}:${head(r)}`;
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(join(configDir(), 'missing.json'), JSON.stringify({ version: 1, entries: { [key]: { m: 99, l: null, u: Date.now() } } }));
    expect((await branch(r, 'feature/ver')).missing).toBe(1);
  });
  it('la copia locale di integrazione con upstream locale o scomparso confronta con l\'integrazione', async () => {
    const r = await develop();
    r.git('push', 'origin', 'develop:release', 'develop:vecchio');
    r.git('fetch');
    r.git('switch', '-c', 'release', 'origin/release');
    r.git('branch', '-u', 'origin/vecchio', 'release');
    r.git('push', 'origin', '--delete', 'vecchio');
    r.git('fetch', '--prune');
    r.commit('non inviato');
    const ws = workspace({ integration: { [r.path]: 'refs/remotes/origin/release' } });
    expect(await branch(r, 'release', ws)).toMatchObject({ state: 'ahead', ahead: 1 });
    r.git('branch', '-u', 'develop', 'release');
    expect(await branch(r, 'release', ws)).toMatchObject({ state: 'ahead', ahead: 1, upstream: null });
  });
  it('una scelta salvata con un percorso che passa da un collegamento simbolico vale anche per i worktree', async () => {
    const r = await develop();
    r.git('push', 'origin', 'develop:release');
    r.git('fetch');
    const link = join(r.path, '..', '..', `ln-${Date.now()}`);
    symlinkSync(join(r.path, '..'), link);
    const linked = join(r.path, '..', 'wt-link');
    r.git('worktree', 'add', '--detach', linked);
    const ws = workspace({ integration: { [join(link, 'work')]: 'refs/remotes/origin/release' } });
    expect(await integrationRef(linked, ws)).toBe('refs/remotes/origin/release');
  });
});

describe('cache dei commit mancanti', () => {
  const cherryCalls = () => vi.mocked(git).mock.calls.filter(([, args]) => args.includes('--cherry-mark')).length;
  const cacheFile = () => join(configDir(), 'missing.json');

  it('la seconda lettura a dati invariati non esegue git cherry', async () => {
    const r = await develop();
    work(r, 'feature/h', 2);
    vi.mocked(git).mockClear();
    const first = await readBranches(r.path, workspace());
    expect(cherryCalls()).toBe(1);
    vi.mocked(git).mockClear();
    expect(await readBranches(r.path, workspace())).toEqual(first);
    expect(cherryCalls()).toBe(0);
  });
  it('non esegue git cherry se non ci sono commit oltre l\'integrazione', async () => {
    const r = await develop();
    work(r, 'feature/e', 0);
    vi.mocked(git).mockClear();
    await readBranches(r.path, workspace());
    expect(cherryCalls()).toBe(0);
  });
  it('un file di cache corrotto si ignora e si ricostruisce', async () => {
    const r = await develop();
    work(r, 'feature/o', 1);
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(cacheFile(), '{ non json');
    expect((await branch(r, 'feature/o')).missing).toBe(1);
    expect(JSON.parse(readFileSync(cacheFile(), 'utf8'))).toBeTypeOf('object');
  });
  it('conserva al massimo 5.000 voci eliminando le meno recenti', async () => {
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) entries[`vecchio:${i}`] = { m: 1, l: null, u: i + 1 };
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(cacheFile(), JSON.stringify({ version: 2, entries }));
    const r = await develop();
    work(r, 'feature/v', 1);
    await readBranches(r.path, workspace());
    const saved = JSON.parse(readFileSync(cacheFile(), 'utf8')).entries as Record<string, unknown>;
    expect(Object.keys(saved)).toHaveLength(5000);
    expect(saved['vecchio:0']).toBeUndefined();
    expect(saved['vecchio:4999']).toBeDefined();
  });
});

describe('completeStatus', () => {
  const status = (over: Partial<RepoStatus> = {}): RepoStatus => ({
    id: 'r', head: 'abc', branch: 'corrente', upstream: 'origin/corrente', ahead: 1, behind: 0, otherAhead: 0,
    files: [], stash: 0, pending: null, lastFetch: null, hasRemote: true, integration: null, ...over,
  });
  const info = (ref: string, state: BranchInfo['state']): BranchInfo => ({
    ref: `refs/heads/${ref}`, sha: 'x', upstream: null, gone: false, ahead: 0, behind: 0, missing: 0, late: 0, state, hint: null, worktree: null,
  });
  it('otherAhead conta gli altri branch da inviare', () => {
    const done = completeStatus(status(), [
      info('corrente', 'ahead'), info('a', 'ahead'), info('b', 'diverged'), info('c', 'unpublished'), info('d', 'pushed'),
    ], 'refs/remotes/origin/develop');
    expect(done).toMatchObject({ otherAhead: 2, integration: 'refs/remotes/origin/develop' });
  });
  it('con HEAD staccato conta tutti i branch da inviare', () => {
    expect(completeStatus(status({ branch: null }), [info('a', 'ahead')], null)).toMatchObject({ otherAhead: 1, integration: null });
  });
});
