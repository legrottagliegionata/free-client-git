import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../shared/api';
import { git } from '../server/git/run';
import { configDir, loadWorkspaces, saveWorkspaces } from '../server/workspace/config';
import { discover, propose } from '../server/workspace/discover';
import { cleanupFixtures, makeRepo } from './fixtures';

vi.mock('../server/git/run', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/git/run')>();
  return { ...original, git: vi.fn(original.git) };
});

let base: string;
let counter = 0;

beforeAll(async () => {
  await makeRepo(); // prepara l'ambiente isolato (GITWORKSPACES_HOME, configurazione git)
  base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-ws-')));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
  cleanupFixtures();
});

// Cartella vuota nuova, dove ogni test costruisce il proprio albero.
let dir: string;
beforeEach(() => {
  dir = join(base, `t${++counter}`);
  mkdirSync(dir);
});

function initAt(...parts: string[]): string {
  const path = join(dir, ...parts);
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: path });
  return path;
}

function workspace(over: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1', name: 'prova', roots: [dir], excluded: [], extra: [], order: [], favorites: [],
    ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null, ...over,
  };
}

const paths = (list: { path: string }[]) => list.map((r) => r.path);

describe('scoperta', () => {
  it('trova i repository fino a 6 livelli e salta node_modules, target, build, dist e le cartelle nascoste', async () => {
    const top = initAt('top');
    const deep = initAt('a', 'b', 'c', 'd', 'e', 'f');
    initAt('a', 'b', 'c', 'd', 'e', 'f2', 'g');
    initAt('node_modules', 'x');
    initAt('target', 'x');
    initAt('build', 'x');
    initAt('dist', 'x');
    initAt('.nascosta', 'x');
    initAt('p', 'node_modules', 'y');
    const found = await discover(workspace());
    expect(paths(found).sort()).toEqual([deep, top].sort());
    const d = found.find((r) => r.path === deep)!;
    expect(d.name).toBe('f');
    expect(d.folder).toBe('a/b/c/d/e/f');
    expect(d.main).toBeNull();
    expect(d.favorite).toBe(false);
    expect(d.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('non cerca repository dentro un altro repository', async () => {
    const outer = initAt('outer');
    initAt('outer', 'sub', 'inner');
    expect(paths(await discover(workspace()))).toEqual([outer]);
  });

  it('mette un worktree sotto il suo repository, anche se è fuori dalle radici', async () => {
    const repo = await makeRepo();
    const root = join(dir, 'radice');
    mkdirSync(root);
    const inside = join(root, 'principale');
    execFileSync('mv', [repo.path, inside]);
    const outside = join(dir, 'altrove-wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'altro', outside], { cwd: inside });
    const other = initAt('radice', 'aaa');
    const found = await discover(workspace({ roots: [root] }));
    expect(paths(found)).toEqual([other, inside, outside]);
    const main = found.find((r) => r.path === inside)!;
    const wt = found.find((r) => r.path === outside)!;
    expect(wt.main).toBe(main.id);
    expect(main.main).toBeNull();
  });

  it('chiede i worktree di più repository insieme, e l\'elenco non dipende da chi risponde prima', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    for (const name of names) {
      initAt(name);
      execFileSync('git', ['-C', join(dir, name), '-c', 'user.name=Prova', '-c', 'user.email=prova@example.com', 'commit', '-q', '--allow-empty', '-m', 'x']);
      execFileSync('git', ['-C', join(dir, name), 'worktree', 'add', '-q', '-b', `di-${name}`, join(base, `fuori-${counter}-${name}`)]);
    }
    const ws = workspace({ roots: [dir] });
    const expected = await discover(ws);
    expect(expected.map((r) => r.name)).toEqual(names.flatMap((name) => [name, `fuori-${counter}-${name}`]));
    const original = vi.mocked(git).getMockImplementation()!;
    let [now, most] = [0, 0];
    vi.mocked(git).mockImplementation((async (cwd: string, args: string[], opts?: never) => {
      if (args[0] !== 'worktree') return original(cwd, args, opts);
      most = Math.max(most, ++now);
      // Il primo risponde per ultimo.
      await new Promise((ok) => setTimeout(ok, 20 * (names.length - names.indexOf(cwd.at(-1)!))));
      try { return await original(cwd, args, opts); } finally { now--; }
    }) as typeof git);
    try { expect(await discover(ws)).toEqual(expected); } finally { vi.mocked(git).mockImplementation(original); }
    expect(most).toBe(names.length);
  });

  it('non elenca due volte un worktree trovato sia su disco sia da git', async () => {
    const repo = await makeRepo();
    const root = join(dir, 'radice');
    mkdirSync(root);
    const main = join(root, 'principale');
    execFileSync('mv', [repo.path, main]);
    const wtPath = join(root, 'collegato');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'altro', wtPath], { cwd: main });
    const found = await discover(workspace({ roots: [root] }));
    expect(paths(found)).toEqual([main, wtPath]);
    expect(found[1]!.main).toBe(found[0]!.id);
  });

  it('elenca con main null un worktree il cui repository principale è fuori dal workspace', async () => {
    const repo = await makeRepo();
    const wtPath = join(dir, 'ws', 'collegato');
    mkdirSync(join(dir, 'ws'));
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'altro', wtPath], { cwd: repo.path });
    const found = await discover(workspace({ roots: [join(dir, 'ws')] }));
    expect(paths(found)).toEqual([wtPath]);
    expect(found[0]!.main).toBeNull();
  });

  it('ignora un worktree la cui cartella non esiste più', async () => {
    const repo = await makeRepo();
    const root = join(dir, 'radice');
    mkdirSync(root);
    const main = join(root, 'principale');
    execFileSync('mv', [repo.path, main]);
    const gone = join(dir, 'sparito');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'altro', gone], { cwd: main });
    rmSync(gone, { recursive: true });
    expect(paths(await discover(workspace({ roots: [root] })))).toEqual([main]);
  });

  it('non elenca i repository bare', async () => {
    const bare = join(dir, 'bare.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const main = initAt('normale');
    expect(paths(await discover(workspace({ extra: [bare] })))).toEqual([main]);
  });

  it('rispetta order; i repository nuovi vanno in fondo in ordine alfabetico', async () => {
    const a = initAt('a');
    const b = initAt('b');
    const c = initAt('c');
    const d = initAt('d');
    const found = await discover(workspace({ order: [c, join(dir, 'inesistente'), a] }));
    expect(paths(found)).toEqual([c, a, b, d]);
  });

  it('applica excluded ed extra', async () => {
    const repo = await makeRepo();
    const root = join(dir, 'radice');
    mkdirSync(root);
    const keep = initAt('radice', 'keep');
    const gone = join(root, 'gone');
    execFileSync('mv', [repo.path, gone]);
    const wt = join(dir, 'wt-di-gone');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'altro', wt], { cwd: gone });
    const extra = initAt('fuori', 'extra');
    const found = await discover(workspace({
      roots: [root, join(dir, 'non-esiste')], excluded: [gone], extra: [extra],
    }));
    expect(paths(found).sort()).toEqual([keep, extra].sort());
  });

  it('un repository raggiunto anche tramite un collegamento simbolico ha un solo id', async () => {
    if (process.platform === 'win32') return;
    const real = initAt('reale');
    const link = join(dir, 'collegamento');
    symlinkSync(real, link);
    const found = await discover(workspace({ roots: [join(dir, 'reale', '..', 'reale')], extra: [link] }));
    expect(found).toHaveLength(1);
    expect(found[0]!.path).toBe(real);
  });

  it('segna i preferiti', async () => {
    const a = initAt('a');
    initAt('b');
    const found = await discover(workspace({ favorites: [a] }));
    expect(found.map((r) => r.favorite)).toEqual([true, false]);
  });
});

describe('propose', () => {
  it('propone un workspace per ogni sottocartella con almeno 2 repository', async () => {
    initAt('s2', 'uno');
    initAt('s2', 'due');
    initAt('s3', 'a');
    initAt('s3', 'b', 'c');
    initAt('s3', 'd');
    initAt('solo', 'x');
    initAt('.nascosta', 'a');
    initAt('.nascosta', 'b');
    const before = existsSync(join(configDir(), 'workspaces.json'));
    const list = await propose(dir);
    expect(list.map((w) => w.name)).toEqual(['s2', 's3']);
    expect(list[0]).toMatchObject({
      roots: [join(dir, 's2')], excluded: [], extra: [], order: [], favorites: [],
      ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null,
    });
    expect(new Set(list.map((w) => w.id)).size).toBe(2);
    expect(existsSync(join(configDir(), 'workspaces.json'))).toBe(before);
  });

  it('propone anche la cartella stessa, per ultima, se contiene direttamente almeno 2 repository', async () => {
    initAt('s2', 'uno');
    initAt('s2', 'due');
    initAt('s2', 'smi', 'a');
    initAt('s2', 'smi', 'b');
    const list = await propose(join(dir, 's2'));
    expect(list.map((w) => [w.name, w.roots])).toEqual([['smi', [join(dir, 's2', 'smi')]], ['s2', [join(dir, 's2')]]]);
    // Un solo repository proprio non basta, e un repository non è una cartella di repository.
    initAt('misto', 'x');
    expect(await propose(join(dir, 'misto'))).toEqual([]);
    expect(await propose(join(dir, 'misto', 'x'))).toEqual([]);
  });
});

describe('configurazione', () => {
  const file = () => join(configDir(), 'workspaces.json');

  it('usa GITWORKSPACES_HOME', () => {
    expect(configDir()).toBe(process.env.GITWORKSPACES_HOME);
  });

  it('senza file restituisce un elenco vuoto e salva e rilegge', async () => {
    rmSync(configDir(), { recursive: true, force: true });
    expect(await loadWorkspaces()).toEqual([]);
    const list = [workspace({ favorites: ['/x'] })];
    await saveWorkspaces(list);
    expect(await loadWorkspaces()).toEqual(list);
    expect(readdirSync(configDir())).toEqual(['workspaces.json']);
  });

  it('due salvataggi ravvicinati: vince l\'ultimo e il file è sempre JSON valido', async () => {
    const saves = Array.from({ length: 20 }, (_, i) => saveWorkspaces([workspace({ name: `n${i}` })]));
    await Promise.all(saves);
    const loaded = await loadWorkspaces();
    expect(loaded.map((w) => w.name)).toEqual(['n19']);
    expect(readdirSync(configDir())).toEqual(['workspaces.json']);
  });

  it('una configurazione illeggibile non viene sovrascritta', async () => {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(file(), '{ non è json');
    await expect(loadWorkspaces()).rejects.toThrow(file());
    expect(readFileSync(file(), 'utf8')).toBe('{ non è json');
  });

  it('una configurazione con forma sbagliata viene rifiutata indicando il percorso', async () => {
    writeFileSync(file(), JSON.stringify({ workspaces: [{ id: 3 }] }));
    await expect(loadWorkspaces()).rejects.toThrow(file());
  });

  it('il salvataggio rifiuta di sostituire un file che non si legge', async () => {
    writeFileSync(file(), '{ non è json');
    await expect(saveWorkspaces([workspace()])).rejects.toThrow(file());
    expect(readFileSync(file(), 'utf8')).toBe('{ non è json');
    const odd = JSON.stringify({ workspaces: [{ id: 3 }] });
    writeFileSync(file(), odd);
    await expect(saveWorkspaces([workspace()])).rejects.toThrow('forma attesa');
    expect(readFileSync(file(), 'utf8')).toBe(odd);
    // Un rifiuto non blocca i salvataggi successivi, una volta sistemato il file.
    rmSync(file());
    await saveWorkspaces([workspace()]);
    expect(await loadWorkspaces()).toHaveLength(1);
  });

  it('una versione più recente viene rifiutata e il file resta com\'è', async () => {
    const future = JSON.stringify({ version: 2, workspaces: [], extra: 'campo nuovo' });
    writeFileSync(file(), future);
    await expect(loadWorkspaces()).rejects.toThrow(/versione 2/);
    await expect(saveWorkspaces([workspace()])).rejects.toThrow(/versione 2/);
    expect(readFileSync(file(), 'utf8')).toBe(future);
    rmSync(file());
  });
});
