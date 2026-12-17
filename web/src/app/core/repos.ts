import type { RepoId, RepoInfo, RepoStatus } from '../../../../shared/api';

export type RepoFilter = 'push' | 'dirty' | 'stash' | 'pending';

export const FILTERS: readonly { key: RepoFilter; label: string }[] = [
  { key: 'push', label: 'Da inviare' },
  { key: 'dirty', label: 'Modificati' },
  { key: 'stash', label: 'Con stash' },
  { key: 'pending', label: 'In sospeso' },
];

// Stash e altri branch appartengono al repository intero: i suoi worktree riportano gli stessi numeri e non si contano di nuovo.
const TESTS: Record<RepoFilter, (s: RepoStatus, worktree: boolean) => boolean> = {
  push: (s, worktree) => s.ahead > 0 || (!worktree && s.otherAhead > 0),
  dirty: (s) => s.files.length > 0,
  stash: (s, worktree) => !worktree && s.stash > 0,
  pending: (s) => s.pending !== null,
};

export function matchesFilter(filter: RepoFilter, repo: RepoInfo, status: RepoStatus | undefined): boolean {
  return status !== undefined && status.error === undefined && TESTS[filter](status, repo.main !== null);
}

export type Totals = Record<RepoFilter, number>;

/** Quanti repository rispondono a ogni filtro. Un repository e i suoi worktree contano uno. */
export function totalsOf(repos: readonly RepoInfo[], statuses: ReadonlyMap<RepoId, RepoStatus>): Totals {
  const count = (filter: RepoFilter) =>
    new Set(repos.filter((r) => matchesFilter(filter, r, statuses.get(r.id))).map((r) => r.main ?? r.id)).size;
  return { push: count('push'), dirty: count('dirty'), stash: count('stash'), pending: count('pending') };
}

/** Per i repository con lo stesso nome, la cartella che li distingue: il minor numero di livelli che basta. */
export function placesOf(repos: readonly RepoInfo[]): ReadonlyMap<RepoId, string> {
  const places = new Map<RepoId, string>();
  const byName = Map.groupBy(repos.filter((r) => r.main === null), (r) => r.name);
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    const parents = same.map((r) => r.path.split(/[\\/]/).filter(Boolean).slice(0, -1));
    const deepest = Math.max(...parents.map((p) => p.length));
    let names: string[] = [];
    for (let levels = 1; levels <= deepest; levels++) {
      names = parents.map((p) => p.slice(-levels).join('/'));
      if (new Set(names).size === names.length) break;
    }
    same.forEach((r, n) => places.set(r.id, names[n]!));
  }
  return places;
}

export interface RepoTitle { name: string; place: string; worktree: boolean }

/** Come si chiama ogni repository fuori dall'elenco laterale: un worktree porta il nome del suo repository, più la propria cartella. */
export function titlesOf(repos: readonly RepoInfo[]): ReadonlyMap<RepoId, RepoTitle> {
  const places = placesOf(repos);
  const names = new Map(repos.map((r) => [r.id, r.name]));
  return new Map(repos.map((r) => [r.id, r.main === null
    ? { name: r.name, place: places.get(r.id) ?? '', worktree: false }
    : { name: names.get(r.main) ?? r.name, place: r.name, worktree: true }]));
}

/** Come si chiama un repository di un'operazione, che nel frattempo può essere stato tolto; finché l'elenco è vuoto non lo si può dire. */
export function titleOf(repos: readonly RepoInfo[], id: RepoId): RepoTitle {
  return titlesOf(repos).get(id) ?? { name: repos.length ? 'Repository non più presente' : '…', place: '', worktree: false };
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export type MarkKind = 'op' | 'dirty' | 'push' | 'other' | 'pull' | 'stash';
export interface Mark { kind: MarkKind; text: string; title: string }

/** I segni accanto al nome di un repository, in ordine di importanza. */
export function marksOf(repo: RepoInfo, s: RepoStatus | undefined): Mark[] {
  if (!s) return [];
  if (s.error !== undefined) return [{ kind: 'op', text: 'errore', title: s.error }];
  const marks: Mark[] = [];
  const worktree = repo.main !== null;
  if (s.pending) marks.push({ kind: 'op', text: s.pending, title: `${s.pending} non concluso` });
  if (s.ahead) marks.push({ kind: 'push', text: `${s.ahead}`, title: `${s.ahead} commit da inviare` });
  if (s.behind) marks.push({ kind: 'pull', text: `${s.behind}`, title: `${s.behind} commit da ricevere, all’ultimo fetch` });
  if (s.files.length) marks.push({ kind: 'dirty', text: `${s.files.length}`, title: plural(s.files.length, 'file modificato', 'file modificati') });
  if (!worktree && s.otherAhead) {
    marks.push({ kind: 'other', text: `${s.otherAhead}`, title: plural(s.otherAhead, 'altro branch con commit da inviare', 'altri branch con commit da inviare') });
  }
  if (!worktree && s.stash) marks.push({ kind: 'stash', text: `${s.stash}`, title: `${s.stash} stash` });
  return marks;
}

/** Branch corrente come testo; null finché lo stato non è arrivato. */
export function branchText(s: RepoStatus | undefined): string | null {
  if (!s) return null;
  if (s.error !== undefined) return s.error;
  return s.branch ?? `HEAD staccato${s.head ? ` su ${s.head.slice(0, 8)}` : ''}`;
}

/** Il branch senza il prefisso fino alla prima barra (feature/, hotfix/), dove lo spazio è poco e il nome intero si legge altrove. */
export const shortBranch = (branch: string): string => branch.slice(branch.indexOf('/') + 1) || branch;

/** Il branch intero se entra in questo numero di caratteri, altrimenti senza il prefisso. */
export const fitBranch = (branch: string, room: number): string => (branch.length > room ? shortBranch(branch) : branch);
