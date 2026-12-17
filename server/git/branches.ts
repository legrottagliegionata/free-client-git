import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { BranchInfo, BranchState, RepoStatus, Workspace } from '../../shared/api';
import { configDir, writeFileAtomic } from '../workspace/config';
import { real, repoId, repoPaths, worktreeList } from '../workspace/discover';
import { readRefs } from './read';
import { git } from './run';
import { withScratch } from './scratch';

const MAX_CACHE_ENTRIES = 5000;
// Cambia quando cambia il significato dei numeri conservati.
const CACHE_VERSION = 2;
// Una voce usata di recente non si riscrive a ogni lettura: si aggiorna solo quando è invecchiata.
const TOUCH_AFTER_MS = 24 * 60 * 60 * 1000;
// Un processo per merge costa troppo, uno solo per tutti non sfrutta gli altri posti.
const MERGES_PER_PROCESS = 16;
const PROTECTED_NAMES = new Set(['develop', 'master', 'main']);

export const HEADS = 'refs/heads/';
export const REMOTES = 'refs/remotes/';

/** Nome senza prefisso: "feature/x" per refs/heads/feature/x e per refs/remotes/origin/feature/x. */
export function shortName(ref: string): string {
  if (ref.startsWith(HEADS)) return ref.slice(HEADS.length);
  if (ref.startsWith(REMOTES)) return ref.slice(REMOTES.length).replace(/^[^/]*\//, '');
  return ref;
}

async function resolves(path: string, ref: string): Promise<boolean> {
  try { await git(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; }
}

/** Percorsi sotto cui l'utente può aver salvato le scelte: il repository stesso e il principale di cui è un worktree collegato. */
function ownerKeys(path: string, commonDir: string | null): string[] {
  return commonDir !== null && basename(commonDir) === '.git' && dirname(commonDir) !== path ? [path, dirname(commonDir)] : [path];
}
/** Nullo se git non risponde: si usa il solo percorso del repository. */
const commonDirOf = (path: string): Promise<string | null> => repoPaths(path).then((p) => p.commonDir, () => null);

/** Le scelte salvate dall'utente che valgono per un repository: se cambiano, ciò che se ne è ricavato non vale più. */
export async function choicesFor(path: string, commonDir: string, ws: Workspace): Promise<string> {
  const keys = ownerKeys(path, commonDir);
  return JSON.stringify([await valuesFor(ws.integration, keys), await valuesFor(ws.done, keys)]);
}

/** Valori salvati sotto uno dei percorsi dati, confrontati per percorso reale: l'utente può averli scritti passando da un collegamento. */
async function valuesFor<T>(record: Record<string, T>, keys: string[]): Promise<T[]> {
  const entries = await Promise.all(Object.entries(record).map(async ([key, value]) => ({ real: await real(key), value })));
  const result: T[] = [];
  for (const key of keys) {
    const wanted = await real(key);
    for (const e of entries) if (e.real === wanted) result.push(e.value);
  }
  return result;
}

/** I branch di integrazione scelti dall'utente per un repository o per un suo worktree, dal più specifico. */
export async function integrationChoices(path: string, commonDir: string | null, ws: Workspace): Promise<string[]> {
  return (await valuesFor(ws.integration, ownerKeys(path, commonDir))).filter(Boolean);
}

/** La prima scelta che esiste, altrimenti quello automatico. */
export async function integrationFrom(path: string, choices: readonly string[]): Promise<string | null> {
  for (const manual of choices) if (await resolves(path, manual)) return manual;
  const conventional = 'refs/remotes/origin/develop';
  if (await resolves(path, conventional)) return conventional;
  try {
    const target = (await git(path, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])).trim();
    if (target && await resolves(path, target)) return target;
  } catch { /* origin/HEAD non c'è */ }
  return null;
}

export async function integrationRef(path: string, ws: Workspace): Promise<string | null> {
  return integrationFrom(path, await integrationChoices(path, await commonDirOf(path), ws));
}

export function isProtected(ref: string, integration: string | null): boolean {
  if (integration !== null && ref === integration) return true;
  const name = shortName(ref);
  return PROTECTED_NAMES.has(name) || (integration !== null && name === shortName(integration));
}

export function completeStatus(s: RepoStatus, branches: Pick<BranchInfo, 'ref' | 'state'>[], integration: string | null): RepoStatus {
  const current = s.branch === null ? null : `${HEADS}${s.branch}`;
  const otherAhead = branches.filter((b) => b.ref !== current && (b.state === 'ahead' || b.state === 'diverged')).length;
  return { ...s, integration, otherAhead };
}

export type RefRow = Awaited<ReturnType<typeof readRefs>>[number];

/** Conta solo un branch remoto: un branch locale o un branch protetto con altro nome (develop, main...) non vuol dire essere stato inviato. */
export function sentUpstream(l: RefRow, integration: string | null) {
  const sent = l.upstream !== null && l.upstream.startsWith(REMOTES) && !(isProtected(l.upstream, integration) && shortName(l.upstream) !== shortName(l.ref));
  return { sent, upstream: sent ? l.upstream : null, gone: sent && l.gone, ahead: sent ? l.ahead : 0, behind: sent ? l.behind : 0 };
}

/** Un upstream remoto che esiste ancora: solo allora i numeri di git sono quelli rispetto al remoto. */
const hasValidUpstream = (l: RefRow) => l.upstream !== null && l.upstream.startsWith(REMOTES) && !l.gone;

/**
 * Stato dei branch locali ricavato dai riferimenti, senza git cherry: basta per sapere quali hanno commit da inviare.
 * Il branch di integrazione locale senza upstream valido si confronta con l'integrazione, con un solo rev-list.
 */
export async function pushStates(path: string, refs: RefRow[], integration: string | null): Promise<Pick<BranchInfo, 'ref' | 'state'>[]> {
  const counterpart = integration === null ? null : `${HEADS}${shortName(integration)}`;
  return Promise.all(refs.filter((r) => r.ref.startsWith(HEADS)).map(async (l) => {
    let counts: { ahead: number; behind: number };
    if (l.ref !== counterpart) counts = sentUpstream(l, integration);
    else if (hasValidUpstream(l)) counts = l;
    else {
      const [behind, ahead] = (await git(path, ['rev-list', '--left-right', '--count', `${integration}...${l.sha}`])).trim().split(/\s+/).map(Number);
      counts = { ahead: ahead ?? 0, behind: behind ?? 0 };
    }
    return { ref: l.ref, state: counts.ahead && counts.behind ? 'diverged' as const : counts.ahead ? 'ahead' as const : 'pushed' as const };
  }));
}

interface CacheEntry { m: number; l: string | null; h?: string | null; hn?: string; u: number }

/** Commit di un branch non ancora in integrazione, per coppia di hash. Si può sempre ricalcolare. */
export class MissingCache {
  private dirty = false;
  /** Merge già guardati durante questa lettura: vero se portano contenuto proprio. Non si salvano. */
  readonly merges = new Map<string, Promise<boolean | null>>();
  private constructor(private entries: Map<string, CacheEntry>, private readonly file: string) {}

  static async load(): Promise<MissingCache> {
    const entries = new Map<string, CacheEntry>();
    const file = join(configDir(), 'missing.json');
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as { version?: number; entries?: Record<string, CacheEntry> };
      if (parsed.version !== CACHE_VERSION) return new MissingCache(entries, file);
      for (const [key, e] of Object.entries(parsed.entries ?? {})) {
        if (e && typeof e.m === 'number' && typeof e.u === 'number' && (e.l === null || typeof e.l === 'string')) entries.set(key, e);
      }
    } catch { /* assente o corrotto: si ricostruisce */ }
    return new MissingCache(entries, file);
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
      await writeFileAtomic(this.file, JSON.stringify({ version: CACHE_VERSION, entries: Object.fromEntries(this.entries) }));
      this.dirty = false;
    } catch { /* è solo una cache: non deve far fallire la lettura */ }
  }
}

type Counts = Map<string, { ahead: number; behind: number }>;
interface Target { ref: string; sha: string }

/**
 * Commit di ciascun riferimento assenti dall'integrazione (ahead) e viceversa (behind), con un solo processo.
 * Si lavora sugli hash già letti: un riferimento mosso nel frattempo si conta con rev-list sul suo hash, mai su un altro stato.
 */
async function countAgainst(path: string, integrationSha: string, targets: Target[]): Promise<Counts> {
  const counts: Counts = new Map();
  if (targets.length === 0) return counts;
  try {
    // L'atomo ahead-behind esiste da git 2.41.
    const out = await git(path, ['for-each-ref', `--format=%(refname)%00%(objectname)%00%(ahead-behind:${integrationSha})`, ...targets.map((t) => t.ref)]);
    const expected = new Map(targets.map((t) => [t.ref, t.sha]));
    for (const line of out.split('\n')) {
      const [ref, sha, pair] = line.split('\0');
      const [ahead, behind] = (pair ?? '').split(' ').map(Number);
      // Un riferimento mosso o sparito dopo la lettura non è un errore: lo si conta sul suo hash.
      if (!ref || sha !== expected.get(ref) || ahead === undefined || behind === undefined || Number.isNaN(ahead + behind)) continue;
      counts.set(ref, { ahead, behind });
    }
  } catch { /* git più vecchio: si passa al conteggio per branch */ }
  await Promise.all(targets.filter((t) => !counts.has(t.ref)).map(async (t) => {
    const [behind, ahead] = (await git(path, ['rev-list', '--left-right', '--count', `${integrationSha}...${t.sha}`])).trim().split(/\s+/).map(Number);
    counts.set(t.ref, { ahead: ahead!, behind: behind! });
  }));
  return counts;
}

/** Dov'è aperto ogni branch: la cartella e il suo id. */
async function checkedOut(path: string): Promise<Map<string, Pick<BranchInfo, 'worktree' | 'worktreeId'>>> {
  const map = new Map<string, Pick<BranchInfo, 'worktree' | 'worktreeId'>>();
  try {
    const records: string[][] = [[]];
    for (const line of await worktreeList(path)) {
      if (line === '') records.push([]);
      else records[records.length - 1]!.push(line);
    }
    for (const record of records) {
      const dir = record.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
      const ref = record.find((l) => l.startsWith('branch '))?.slice('branch '.length);
      if (dir && ref) map.set(ref, { worktree: dir, worktreeId: await repoId(dir) });
    }
  } catch { /* senza elenco dei worktree il branch risulta libero */ }
  return map;
}

/** Quali di questi merge portano contenuto proprio. Di quelli che git non riesce a rifare non dice nulla. */
async function readMerges(path: string, commonDir: string, merges: string[]): Promise<Map<string, boolean>> {
  let out: string;
  try {
    out = await withScratch(path, commonDir, merges[0]!, (options) => git(path, [...options, 'show', '--stdin', '--remerge-diff', '--no-ext-diff', '--no-textconv', '--format=%x00%H'], { input: `${merges.join('\n')}\n` }));
  } catch {
    if (merges.length === 1) return new Map();
    // Uno che non si riesce a rifare non deve rendere incerti gli altri.
    return new Map((await Promise.all(merges.map((m) => readMerges(path, commonDir, [m])))).flatMap((found) => [...found]));
  }
  // Nel contenuto di un file può esserci un carattere nullo: ogni parte comincia dove segue uno degli hash chiesti.
  const found = new Map<string, boolean>();
  for (const part of out.split('\0')) {
    const sha = part.split('\n', 1)[0]!;
    if (merges.includes(sha)) found.set(sha, part.slice(sha.length).trim() !== '');
  }
  return found;
}

/** content: nullo se non si è potuto sapere. Un merge si guarda una volta sola, anche se è in più branch. */
async function checkMerges(path: string, commonDir: string | null, merges: string[], cache: MissingCache): Promise<{ merge: string; content: boolean | null }[]> {
  const key = (merge: string) => `${path}\0${merge}`;
  const unread = merges.filter((m) => !cache.merges.has(key(m)));
  for (let n = 0; n < unread.length; n += MERGES_PER_PROCESS) {
    const some = unread.slice(n, n + MERGES_PER_PROCESS);
    const read = commonDir === null ? Promise.resolve(new Map<string, boolean>()) : readMerges(path, commonDir, some);
    for (const m of some) cache.merges.set(key(m), read.then((found) => found.get(m) ?? null));
  }
  return Promise.all(merges.map(async (merge) => ({ merge, content: await cache.merges.get(key(merge))! })));
}

/**
 * Commit del branch non in integrazione e l'ultimo di essi. Come git cherry, riconosce i commit con hash diverso; ai merge non
 * guarda, e quindi un merge che porta contenuto proprio (risoluzioni, modifiche) conta come lavoro mancante.
 */
async function missingOf(path: string, commonDir: string | null, integrationSha: string, sha: string, ahead: number, cache: MissingCache): Promise<{ key: string; entry: CacheEntry }> {
  const key = `${integrationSha}:${sha}`;
  if (ahead === 0) return { key, entry: { m: 0, l: null, u: 0 } };
  const cached = cache.get(key);
  if (cached) return { key, entry: cached };
  // Un processo solo per branch: quando si sposta l'integrazione si rifanno tutti.
  const own = (await git(path, ['rev-list', '--cherry-mark', '--right-only', '--parents', `${integrationSha}...${sha}`])).split('\n').filter(Boolean)
    .map((line) => { const [commit, ...parents] = line.slice(1).split(' '); return { commit: commit!, merge: parents.length > 1, same: line.startsWith('=') }; });
  const plus = own.filter((c) => !c.merge && !c.same).map((c) => c.commit);
  const merges = await checkMerges(path, commonDir, own.filter((c) => c.merge).map((c) => c.commit), cache);
  // Se il controllo non riesce non si conclude che il merge sia vuoto, e il risultato non si conserva.
  const uncertain = merges.some((m) => m.content === null);
  const withContent = merges.filter((m) => m.content !== false).map((m) => m.merge);
  // rev-list elenca dal più recente.
  const value = { m: plus.length + withContent.length, l: plus[0] ?? withContent[0] ?? null };
  return { key, entry: uncertain ? { ...value, u: 0 } : cache.set(key, value) };
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Commit di integrazione che dice di aver portato il branch: per nome, altrimenti con lo stesso oggetto (titolo) dell'ultimo commit mancante. */
async function hintFor(path: string, integrationSha: string, sha: string, name: string, last: string | null): Promise<string | null> {
  const exclude = `${sha}..${integrationSha}`;
  // Il nome non deve far parte di un nome più lungo: feature/S3-1 non è feature/S3-12.
  const mention = new RegExp(`(?<![A-Za-z0-9._/-])${escapeRegExp(name)}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`);
  const byName = (await git(path, ['log', '--reverse', '--format=%H%x00%B%x01', '--fixed-strings', `--grep=${name}`, exclude, '--']))
    .split('\x01').map((r) => r.replace(/^\n/, '').split('\0')).find(([, message]) => message !== undefined && mention.test(message))?.[0];
  if (byName) return byName;
  if (!last) return null;
  const subject = (await git(path, ['show', '-s', '--format=%s', last])).trim();
  const out = await git(path, ['log', '--reverse', '--format=%H%x00%s', exclude, '--']);
  return out.split('\n').map((l) => l.split('\0')).find(([, s]) => s === subject)?.[0] ?? null;
}

export interface RepoScan {
  integration: string | null;
  /** Branch locali, compresa la copia locale del branch di integrazione. */
  branches: BranchInfo[];
  /** Ref della copia locale del branch di integrazione, se esiste. */
  counterpart: string | null;
  /** I riferimenti da cui sono ricavati i branch. */
  refs: RefRow[];
  /** Branch presenti solo sul remoto il cui nome soddisfa il filtro. Se sono gli stessi dell'ultima volta non li riconta. */
  remoteOnly(accept: (name: string) => boolean, cache: MissingCache): Promise<BranchInfo[]>;
}

export async function scanRepo(path: string, ws: Workspace, cache: MissingCache, commonDir?: string): Promise<RepoScan> {
  const common = commonDir ?? await commonDirOf(path);
  const [integration, refs, worktrees] = await Promise.all([integrationChoices(path, common, ws).then((choices) => integrationFrom(path, choices)), readRefs(path), checkedOut(path)]);
  const locals = refs.filter((r) => r.ref.startsWith(HEADS));
  const remotes = refs.filter((r) => r.ref.startsWith(REMOTES));
  const counterpart = integration === null ? null : (locals.find((l) => l.ref === `${HEADS}${shortName(integration)}`)?.ref ?? null);

  let integrationSha = '';
  if (integration !== null) {
    integrationSha = refs.find((r) => r.ref === integration)?.sha ?? (await git(path, ['rev-parse', `${integration}^{commit}`])).trim();
  }
  const counts = integration === null ? new Map() as Counts : await countAgainst(path, integrationSha, locals);
  const countsOf = (ref: string) => counts.get(ref)!;
  const doneMarks = await valuesFor(ws.done, ownerKeys(path, common));
  const marked = (ref: string, sha: string) => doneMarks.some((d) => d[ref] === sha);

  const branches = await Promise.all(locals.map(async (l): Promise<BranchInfo> => {
    const base = { ref: l.ref, sha: l.sha, worktree: null, ...worktrees.get(l.ref), hint: null };
    if (l.ref === counterpart) {
      // Senza un upstream remoto valido si confronta con l'integrazione: un commit non inviato non è "inviato".
      const c = hasValidUpstream(l) ? { ahead: l.ahead, behind: l.behind } : countsOf(l.ref);
      const state: BranchState = c.ahead && c.behind ? 'diverged' : c.ahead ? 'ahead' : c.behind ? 'behind' : 'pushed';
      return { ...base, gone: l.gone && l.upstream !== null && l.upstream.startsWith(REMOTES), upstream: l.upstream?.startsWith(REMOTES) ? l.upstream : null, ahead: c.ahead, behind: c.behind, missing: 0, late: 0, state };
    }
    const { upstream, gone, ahead, behind } = sentUpstream(l, integration);

    let missing: number | null = null;
    let late: number | null = null;
    let hint: string | null = null;
    let found: { key: string; entry: CacheEntry } | null = null;
    if (integration !== null) {
      const c = countsOf(l.ref);
      found = await missingOf(path, common, integrationSha, l.sha, c.ahead, cache);
      missing = found.entry.m;
      late = c.behind;
    }

    let state: BranchState;
    if (!upstream) state = missing === 0 ? 'new' : 'unpublished';
    else if (ahead && behind) state = 'diverged';
    else if (ahead) state = 'ahead';
    else if (behind) state = 'behind';
    else if (missing === 0) state = 'done';
    else if (gone && missing !== null) {
      state = marked(l.ref, l.sha) ? 'done' : 'check';
      if (state === 'check' && found) {
        const name = shortName(l.ref);
        if (found.entry.h === undefined || found.entry.hn !== name) {
          found.entry.h = await hintFor(path, integrationSha, l.sha, name, found.entry.l);
          found.entry.hn = name;
          cache.markDirty();
        }
        hint = found.entry.h ?? null;
      }
    } else state = 'pushed';
    return { ...base, gone, upstream, ahead, behind, missing, late, state, hint };
  }));

  let counted: { wanted: string; result: BranchInfo[] } | null = null;
  async function remoteOnly(accept: (name: string) => boolean, cache: MissingCache): Promise<BranchInfo[]> {
    const localNames = new Set(locals.map((l) => shortName(l.ref)));
    const tracked = new Set(locals.map((l) => l.upstream).filter((u): u is string => u !== null));
    const wanted = remotes.filter((r) => r.ref !== integration && !tracked.has(r.ref) && !localNames.has(shortName(r.ref)) && accept(shortName(r.ref)));
    const names = wanted.map((r) => r.ref).join('\n');
    if (counted?.wanted === names) return counted.result;
    const remoteCounts = integration === null ? new Map() as Counts : await countAgainst(path, integrationSha, wanted);
    const result = await Promise.all(wanted.map(async (r): Promise<BranchInfo> => {
      let missing: number | null = null;
      let late: number | null = null;
      if (integration !== null) {
        const c = remoteCounts.get(r.ref)!;
        missing = (await missingOf(path, common, integrationSha, r.sha, c.ahead, cache)).entry.m;
        late = c.behind;
      }
      return {
        ref: r.ref, sha: r.sha, upstream: r.ref, gone: false, ahead: 0, behind: 0, missing, late,
        state: missing === 0 ? 'done' : 'pushed', hint: null, worktree: null,
      };
    }));
    counted = { wanted: names, result };
    return result;
  }

  return { integration, branches, counterpart, refs, remoteOnly };
}

export async function readBranches(path: string, ws: Workspace): Promise<BranchInfo[]> {
  const cache = await MissingCache.load();
  const { branches } = await scanRepo(path, ws, cache);
  await cache.save();
  return branches;
}
