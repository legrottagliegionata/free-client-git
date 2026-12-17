import { createHash, randomUUID } from 'node:crypto';
import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { FoundRepo, RepoId, RepoInfo, Workspace } from '../../shared/api';
import { git, GitError } from '../git/run';
import { DEFAULT_TICKET_PATTERN } from './config';

const MAX_DEPTH = 6;
const SKIPPED = new Set(['node_modules', 'target', 'build', 'dist']);

const skipped = (name: string) => name.startsWith('.') || SKIPPED.has(name);

export async function real(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); } catch { return absolute; }
}

/** L'id si calcola dal percorso reale: lo stesso repository raggiunto da due strade ha un solo id. */
export async function repoId(path: string): Promise<RepoId> {
  return createHash('sha256').update(await real(path)).digest('hex').slice(0, 16);
}

export async function repoPaths(path: string): Promise<{ gitDir: string; commonDir: string }> {
  const out = await git(path, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = out.split('\n');
  if (!gitDir || !commonDir) throw new Error(`Risposta inattesa da git rev-parse in ${path}`);
  return { gitDir: await real(gitDir), commonDir: await real(commonDir) };
}

async function exists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

// -z (git 2.36) rende sicuri i percorsi con a capo; i record sono separati da una riga vuota in entrambe le forme.
export async function worktreeList(cwd: string): Promise<string[]> {
  try {
    return (await git(cwd, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
  } catch {
    return (await git(cwd, ['worktree', 'list', '--porcelain'])).split('\n');
  }
}

interface Linked { path: string }

/** Worktree collegati di un repository, esclusi il principale, i bare e quelli con la cartella scomparsa. */
async function linkedWorktrees(main: string): Promise<Linked[]> {
  const records: string[][] = [[]];
  for (const line of await worktreeList(main)) {
    if (line === '') records.push([]);
    else records[records.length - 1]!.push(line);
  }
  const result: Linked[] = [];
  for (const record of records.slice(1)) {
    const first = record[0];
    if (!first?.startsWith('worktree ') || record.includes('bare')) continue;
    const path = first.slice('worktree '.length);
    if (await exists(path)) result.push({ path });
  }
  return result;
}

async function walk(root: string, depth: number, found: string[]): Promise<void> {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return; }
  if (entries.some((e) => e.name === '.git')) { found.push(root); return; }
  if (depth >= MAX_DEPTH) return;
  for (const entry of entries.filter((e) => e.isDirectory() && !skipped(e.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    await walk(join(root, entry.name), depth + 1, found);
  }
}

interface Candidate { path: string; id: RepoId; mainId: RepoId | null; isMain: boolean }

async function inspect(path: string): Promise<Candidate | null> {
  try {
    const { gitDir, commonDir } = await repoPaths(path);
    const id = await repoId(path);
    if (gitDir === commonDir) return { path, id, mainId: null, isMain: true };
    // Un repository principale con la cartella git chiamata in altro modo (o bare) non ha un percorso di lavoro da indicare.
    const mainId = basename(commonDir) === '.git' ? await repoId(dirname(commonDir)) : null;
    return { path, id, mainId, isMain: false };
  } catch {
    return null;
  }
}

function folderOf(path: string, roots: string[]): string {
  for (const root of roots) {
    const rel = relative(root, path);
    if (rel === '') return '.';
    if (!rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  }
  return path.split(sep).join('/');
}

export async function discover(ws: Workspace): Promise<RepoInfo[]> {
  const roots = ws.roots.map((r) => resolve(r));
  const onDisk: string[] = [];
  for (const root of roots) await walk(root, 0, onDisk);
  for (const extra of ws.extra) {
    if (await exists(join(resolve(extra), '.git'))) onDisk.push(resolve(extra));
  }

  const candidates = new Map<RepoId, Candidate>();
  const add = (c: Candidate) => { if (!candidates.has(c.id)) candidates.set(c.id, c); };
  const inspected = (await Promise.all(onDisk.map(inspect))).filter((c): c is Candidate => c !== null);
  for (const c of inspected) add(c);
  // Insieme, perché è ciò per cui si aspetta di più all'avvio; si aggiungono poi nell'ordine dei repository, non in quello delle risposte.
  const mains = inspected.filter((c) => c.isMain);
  const worktrees = await Promise.all(mains.map(async (main): Promise<Candidate[]> => {
    // Il principale resta elencato anche se git non risponde.
    const linked = await linkedWorktrees(main.path).catch(() => []);
    return Promise.all(linked.map(async ({ path }) => ({ path, id: await repoId(path), mainId: main.id, isMain: false })));
  }));
  for (const found of worktrees.flat()) add(found);

  const excluded = new Set(await Promise.all(ws.excluded.map(repoId)));
  const kept = [...candidates.values()].filter((c) => !excluded.has(c.id) && !(c.mainId && excluded.has(c.mainId)));
  const byPath = (a: Candidate, b: Candidate) => a.path.localeCompare(b.path);

  // Si ordinano le "unità": repository principali e worktree orfani; i worktree seguono il proprio principale.
  const present = new Set(kept.map((c) => c.id));
  const linkedOf = (id: RepoId) => kept.filter((c) => c.mainId === id).sort(byPath);
  const units = kept.filter((c) => !c.mainId || !present.has(c.mainId));
  const rank = new Map<RepoId, number>();
  for (const [index, path] of ws.order.entries()) {
    const id = await repoId(path);
    if (!rank.has(id)) rank.set(id, index);
  }
  units.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || byPath(a, b));

  const favorites = new Set(await Promise.all(ws.favorites.map(repoId)));
  return units.flatMap((unit) => [unit, ...linkedOf(unit.id)]).map((c) => ({
    id: c.id,
    name: basename(c.path),
    folder: folderOf(c.path, roots),
    path: c.path,
    main: c.mainId && present.has(c.mainId) ? c.mainId : null,
    favorite: favorites.has(c.id),
  }));
}

/** Il repository in una cartella indicata dall'utente. Se non ce n'è uno, l'errore dice perché. */
export async function repositoryAt(path: unknown): Promise<FoundRepo> {
  const refuse = (message: string) => new GitError('invalid', message);
  if (typeof path !== 'string' || !isAbsolute(path)) throw refuse('Scrivi il percorso completo della cartella');
  const folder = resolve(path);
  if (!await exists(folder)) throw refuse('Questa cartella non esiste');
  if (!await exists(join(folder, '.git')) || !await inspect(folder)) throw refuse('Questa cartella non è un repository git: indica quella che contiene .git');
  return { id: await repoId(folder), path: folder, name: basename(folder) };
}

function proposal(root: string): Workspace {
  return {
    id: randomUUID(), name: basename(root) || root, roots: [root], excluded: [], extra: [], order: [], favorites: [],
    ticketPattern: DEFAULT_TICKET_PATTERN, integration: {}, done: {}, autoFetchMinutes: null,
  };
}

const enough = async (ws: Workspace) => (await discover(ws)).filter((r) => r.main === null).length >= 2;

/** Un workspace per ogni sottocartella con almeno due repository; per ultima la cartella stessa, se ne contiene direttamente almeno due. */
export async function propose(folder: string): Promise<Workspace[]> {
  const base = resolve(folder);
  const entries = await readdir(base, { withFileTypes: true });
  const result: Workspace[] = [];
  const folders = entries.filter((e) => e.isDirectory() && !skipped(e.name)).map((e) => join(base, e.name)).sort((a, b) => a.localeCompare(b));
  for (const root of folders) {
    const ws = proposal(root);
    if (await enough(ws)) result.push(ws);
  }
  // Solo i repository diretti: quelli più in basso sono già nelle sottocartelle.
  const itself = proposal(base);
  if (!entries.some((e) => e.name === '.git') && await enough({ ...itself, roots: [], extra: folders })) result.push(itself);
  return result;
}
