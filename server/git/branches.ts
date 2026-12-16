import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BranchInfo, BranchState, RepoStatus, Workspace } from '../../shared/api';
import { configDir, writeFileAtomic } from '../workspace/config';
import { worktreeList } from '../workspace/discover';
import { readRefs } from './read';
import { git } from './run';

const MAX_CACHE_ENTRIES = 5000;
// Una voce usata di recente non si riscrive a ogni lettura: si aggiorna solo quando è invecchiata.
const TOUCH_AFTER_MS = 24 * 60 * 60 * 1000;
const PROTECTED_NAMES = new Set(['develop', 'master', 'main']);

const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/';

/** Nome senza prefisso: "feature/x" per refs/heads/feature/x e per refs/remotes/origin/feature/x. */
export function shortName(ref: string): string {
  if (ref.startsWith(HEADS)) return ref.slice(HEADS.length);
  if (ref.startsWith(REMOTES)) return ref.slice(REMOTES.length).replace(/^[^/]*\//, '');
  return ref;
}

async function resolves(path: string, ref: string): Promise<boolean> {
  try { await git(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; }
}

export async function integrationRef(path: string, ws: Workspace): Promise<string | null> {
  const manual = ws.integration[path];
  if (manual && await resolves(path, manual)) return manual;
  const conventional = 'refs/remotes/origin/develop';
  if (await resolves(path, conventional)) return conventional;
  try {
    const target = (await git(path, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])).trim();
    if (target && await resolves(path, target)) return target;
  } catch { /* origin/HEAD non c'è */ }
  return null;
}

export function isProtected(ref: string, integration: string | null): boolean {
  if (integration !== null && ref === integration) return true;
  const name = shortName(ref);
  return PROTECTED_NAMES.has(name) || (integration !== null && name === shortName(integration));
}

export function completeStatus(s: RepoStatus, branches: BranchInfo[], integration: string | null): RepoStatus {
  const current = s.branch === null ? null : `${HEADS}${s.branch}`;
  const otherAhead = branches.filter((b) => b.ref !== current && (b.state === 'ahead' || b.state === 'diverged')).length;
  return { ...s, integration, otherAhead };
}

interface CacheEntry { m: number; l: string | null; h?: string | null; u: number }

/** Commit di un branch non ancora in integrazione, per coppia di hash. Si può sempre ricalcolare. */
export class MissingCache {
  private dirty = false;
  private constructor(private entries: Map<string, CacheEntry>) {}

  static async load(): Promise<MissingCache> {
    const entries = new Map<string, CacheEntry>();
    try {
      const parsed = JSON.parse(await readFile(join(configDir(), 'missing.json'), 'utf8')) as { entries?: Record<string, CacheEntry> };
      for (const [key, e] of Object.entries(parsed.entries ?? {})) {
        if (e && typeof e.m === 'number' && typeof e.u === 'number' && (e.l === null || typeof e.l === 'string')) entries.set(key, e);
      }
    } catch { /* assente o corrotto: si ricostruisce */ }
    return new MissingCache(entries);
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry && Date.now() - entry.u > TOUCH_AFTER_MS) { entry.u = Date.now(); this.dirty = true; }
    return entry;
  }

  set(key: string, entry: Omit<CacheEntry, 'u'>): CacheEntry {
    const stored = { ...entry, u: Date.now() };
    this.entries.set(key, stored);
    this.dirty = true;
    return stored;
  }

  markDirty(): void { this.dirty = true; }

  async save(): Promise<void> {
    if (!this.dirty) return;
    if (this.entries.size > MAX_CACHE_ENTRIES) {
      const oldest = [...this.entries].sort((a, b) => a[1].u - b[1].u).slice(0, this.entries.size - MAX_CACHE_ENTRIES);
      for (const [key] of oldest) this.entries.delete(key);
    }
    try {
      await writeFileAtomic(join(configDir(), 'missing.json'), JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }));
      this.dirty = false;
    } catch { /* è solo una cache: non deve far fallire la lettura */ }
  }
}

type Counts = Map<string, { ahead: number; behind: number }>;

/** Commit di ciascun riferimento assenti dall'integrazione (ahead) e viceversa (behind), con un solo processo. */
async function countAgainst(path: string, integration: string, refs: string[]): Promise<Counts> {
  const counts: Counts = new Map();
  if (refs.length === 0) return counts;
  try {
    // L'atomo ahead-behind esiste da git 2.41.
    const out = await git(path, ['for-each-ref', `--format=%(refname)%00%(ahead-behind:${integration})`, ...refs]);
    for (const line of out.split('\n')) {
      const [ref, pair] = line.split('\0');
      const [ahead, behind] = (pair ?? '').split(' ').map(Number);
      if (ref && ahead !== undefined && behind !== undefined && !Number.isNaN(ahead + behind)) counts.set(ref, { ahead, behind });
    }
    if (counts.size === refs.length) return counts;
  } catch { /* git più vecchio: si passa al conteggio per branch */ }
  await Promise.all(refs.map(async (ref) => {
    const [behind, ahead] = (await git(path, ['rev-list', '--left-right', '--count', `${integration}...${ref}`])).trim().split(/\s+/).map(Number);
    counts.set(ref, { ahead: ahead ?? 0, behind: behind ?? 0 });
  }));
  return counts;
}

async function checkedOut(path: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const records: string[][] = [[]];
    for (const line of await worktreeList(path)) {
      if (line === '') records.push([]);
      else records[records.length - 1]!.push(line);
    }
    for (const record of records) {
      const dir = record.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
      const ref = record.find((l) => l.startsWith('branch '))?.slice('branch '.length);
      if (dir && ref) map.set(ref, dir);
    }
  } catch { /* senza elenco dei worktree il branch risulta libero */ }
  return map;
}

/** Commit del branch non in integrazione (git cherry: riconosce anche quelli con hash diverso) e l'ultimo di essi. */
async function missingOf(path: string, integration: string, integrationSha: string, ref: string, sha: string, ahead: number, cache: MissingCache): Promise<{ key: string; entry: CacheEntry }> {
  const key = `${integrationSha}:${sha}`;
  if (ahead === 0) return { key, entry: { m: 0, l: null, u: 0 } };
  const cached = cache.get(key);
  if (cached) return { key, entry: cached };
  const lines = (await git(path, ['cherry', integration, ref])).split('\n').filter((l) => l.startsWith('+ '));
  return { key, entry: cache.set(key, { m: lines.length, l: lines.at(-1)?.slice(2) ?? null }) };
}

async function hintFor(path: string, integration: string, ref: string, last: string | null): Promise<string | null> {
  const range = `${ref}..${integration}`;
  const byName = (await git(path, ['log', '--reverse', '--format=%H', '--fixed-strings', `--grep=${shortName(ref)}`, range, '--'])).split('\n')[0];
  if (byName) return byName;
  if (!last) return null;
  const tree = (await git(path, ['rev-parse', `${last}^{tree}`])).trim();
  const out = await git(path, ['log', '--reverse', '--format=%H %T', range, '--']);
  return out.split('\n').find((l) => l.endsWith(` ${tree}`))?.split(' ')[0] ?? null;
}

export interface RepoScan {
  integration: string | null;
  /** Branch locali, compresa la copia locale del branch di integrazione. */
  branches: BranchInfo[];
  /** Ref della copia locale del branch di integrazione, se esiste. */
  counterpart: string | null;
  /** Branch presenti solo sul remoto il cui nome soddisfa il filtro. */
  remoteOnly(accept: (name: string) => boolean): Promise<BranchInfo[]>;
}

export async function scanRepo(path: string, ws: Workspace, cache: MissingCache): Promise<RepoScan> {
  const [integration, refs, worktrees] = await Promise.all([integrationRef(path, ws), readRefs(path), checkedOut(path)]);
  const locals = refs.filter((r) => r.ref.startsWith(HEADS));
  const remotes = refs.filter((r) => r.ref.startsWith(REMOTES));
  const counterpart = integration === null ? null : (locals.find((l) => l.ref === `${HEADS}${shortName(integration)}`)?.ref ?? null);

  let integrationSha = '';
  if (integration !== null) {
    integrationSha = refs.find((r) => r.ref === integration)?.sha ?? (await git(path, ['rev-parse', `${integration}^{commit}`])).trim();
  }
  const counts = integration === null ? new Map() as Counts : await countAgainst(path, integration, locals.map((l) => l.ref));
  const marked = ws.done[path] ?? {};

  const branches = await Promise.all(locals.map(async (l): Promise<BranchInfo> => {
    const base = { ref: l.ref, sha: l.sha, gone: l.gone, worktree: worktrees.get(l.ref) ?? null, hint: null };
    if (l.ref === counterpart) {
      const state: BranchState = l.ahead && l.behind ? 'diverged' : l.ahead ? 'ahead' : l.behind ? 'behind' : 'pushed';
      return { ...base, upstream: l.upstream, ahead: l.ahead, behind: l.behind, missing: 0, late: 0, state };
    }
    // Seguire il branch di integrazione con un altro nome non equivale a essere stato inviato.
    const upstream = l.upstream !== integration ? l.upstream : null;
    const ahead = upstream ? l.ahead : 0;
    const behind = upstream ? l.behind : 0;

    let missing: number | null = null;
    let late: number | null = null;
    let hint: string | null = null;
    let last: { key: string; entry: CacheEntry } | null = null;
    if (integration !== null) {
      const c = counts.get(l.ref) ?? { ahead: 0, behind: 0 };
      last = await missingOf(path, integration, integrationSha, l.ref, l.sha, c.ahead, cache);
      missing = last.entry.m;
      late = c.behind;
    }

    let state: BranchState;
    if (!upstream) state = missing === 0 ? 'new' : 'unpublished';
    else if (ahead && behind) state = 'diverged';
    else if (ahead) state = 'ahead';
    else if (behind) state = 'behind';
    else if (missing === 0) state = 'done';
    else if (l.gone && missing !== null) {
      state = marked[l.ref] === l.sha ? 'done' : 'check';
      if (state === 'check' && integration !== null && last) {
        if (last.entry.h === undefined) { last.entry.h = await hintFor(path, integration, l.ref, last.entry.l); cache.markDirty(); }
        hint = last.entry.h ?? null;
      }
    } else state = 'pushed';
    return { ...base, upstream, ahead, behind, missing, late, state, hint };
  }));

  async function remoteOnly(accept: (name: string) => boolean): Promise<BranchInfo[]> {
    const localNames = new Set(locals.map((l) => shortName(l.ref)));
    const tracked = new Set(locals.map((l) => l.upstream).filter((u): u is string => u !== null));
    const wanted = remotes.filter((r) => r.ref !== integration && !tracked.has(r.ref) && !localNames.has(shortName(r.ref)) && accept(shortName(r.ref)));
    const remoteCounts = integration === null ? new Map() as Counts : await countAgainst(path, integration, wanted.map((r) => r.ref));
    return Promise.all(wanted.map(async (r): Promise<BranchInfo> => {
      let missing: number | null = null;
      let late: number | null = null;
      if (integration !== null) {
        const c = remoteCounts.get(r.ref) ?? { ahead: 0, behind: 0 };
        missing = (await missingOf(path, integration, integrationSha, r.ref, r.sha, c.ahead, cache)).entry.m;
        late = c.behind;
      }
      return {
        ref: r.ref, sha: r.sha, upstream: r.ref, gone: false, ahead: 0, behind: 0, missing, late,
        state: missing === 0 ? 'done' : 'pushed', hint: null, worktree: null,
      };
    }));
  }

  return { integration, branches, counterpart, remoteOnly };
}

export async function readBranches(path: string, ws: Workspace): Promise<BranchInfo[]> {
  const cache = await MissingCache.load();
  const { branches } = await scanRepo(path, ws, cache);
  await cache.save();
  return branches;
}
