import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { ChangeKind, RepoId, RepoInfo } from '../shared/api';
import { repoPaths } from './workspace/discover';

const GROUP_MS = 300;
const IGNORED_DIRS = new Set(['objects', 'logs']);

const REF_FOLDERS = new Set(['heads', 'remotes']);

// Ciò che nella cartella git riguarda solo lo stato di quel repository: l'indice e le operazioni in sospeso. Tutto il resto, anche
// ciò che non si conosce, si tratta come un cambiamento dei riferimenti: nel dubbio si rilegge di più.
const OWN_STATE = /^(?:index|COMMIT_EDITMSG|ORIG_HEAD|AUTO_MERGE|MERGE_(?:HEAD|MSG|MODE|RR)|SQUASH_MSG|(?:CHERRY_PICK|REVERT|REBASE)_HEAD|rebase-(?:merge|apply)|sequencer)$/;

type Kind = 'gitdir' | 'refs' | 'worktrees';

const WIDTH: Record<ChangeKind, number> = { index: 0, refs: 1, worktrees: 2 };
const wider = (a: ChangeKind | undefined, b: ChangeKind): ChangeKind => (a !== undefined && WIDTH[a] > WIDTH[b] ? a : b);

// Un nome di branch può essere "logs/y": le cartelle da ignorare valgono solo nella cartella git, non dentro refs.
function ignored(kind: Kind, name: string | null): boolean {
  if (name === null) return false;
  if (name.endsWith('.lock')) return true;
  const first = name.split(/[\\/]/)[0]!;
  return kind === 'gitdir' ? IGNORED_DIRS.has(first) : kind === 'refs' && !REF_FOLDERS.has(first);
}

function worktreeNames(commonDir: string): string {
  try { return readdirSync(join(commonDir, 'worktrees')).sort().join('/'); } catch { return ''; }
}

/** Un repository principale con i suoi worktree: condividono la cartella comune di git, e quindi i riferimenti. */
interface Family {
  commonDir: string;
  ids: RepoId[];
  worktrees: string;
  /** Avvisi da dare. */
  pending: Map<RepoId, ChangeKind>;
  /** Può essere cambiato anche l'elenco dei worktree: si guarda al momento di avvisare. */
  check: boolean;
  timer: NodeJS.Timeout | undefined;
}

export interface Watching {
  close(): void;
  /** Dà subito gli avvisi raccolti: serve a chi sta per chiudere. */
  flush(): void;
  ready: Promise<void>;
  failed(): boolean;
}

/**
 * Segue la cartella git di ogni repository e di ogni worktree (senza scendere), l'elenco dei worktree, e i riferimenti in refs/heads e refs/remotes.
 * Le modifiche ravvicinate dello stesso repository diventano una notifica sola, con il cambiamento più ampio.
 * `ready` si risolve quando gli osservatori sono attivi.
 */
export function watchRepos(repos: RepoInfo[], onChange: (id: RepoId, what: ChangeKind) => void): Watching {
  const watchers: FSWatcher[] = [];
  const families: Family[] = [];
  let closed = false;
  let broken = false;

  const flush = (family: Family) => {
    clearTimeout(family.timer);
    family.timer = undefined;
    if (family.check) {
      family.check = false;
      const now = worktreeNames(family.commonDir);
      // Alcuni sistemi segnalano la cartella dei worktree anche quando cambia solo il contenuto di uno di essi.
      if (now !== family.worktrees) for (const id of family.ids) family.pending.set(id, 'worktrees');
      family.worktrees = now;
    }
    const pending = [...family.pending];
    family.pending.clear();
    if (!closed) for (const [id, what] of pending) onChange(id, what);
  };

  const note = (family: Family, ids: RepoId[], what: ChangeKind | null) => {
    if (closed) return;
    if (what === null) family.check = true;
    else for (const id of ids) family.pending.set(id, wider(family.pending.get(id), what));
    family.timer ??= setTimeout(() => flush(family), GROUP_MS);
  };

  /** own: il repository di cui questa è la cartella git; nessuno se è solo quella comune di worktree il cui principale non si segue. */
  const changed = (family: Family, kind: Kind, own: RepoId[], name: string | null) => {
    if (ignored(kind, name)) return;
    if (kind === 'refs') return note(family, family.ids, 'refs');
    if (kind === 'worktrees' || name === 'worktrees') return note(family, [], null);
    if (name === null) { note(family, family.ids, 'refs'); return note(family, [], null); }
    if (name === 'gitdir') return note(family, family.ids, 'worktrees'); // dice dov'è la cartella di un worktree
    if (OWN_STATE.test(name)) return note(family, own, 'index');
    if (name === 'FETCH_HEAD') return note(family, family.ids, 'index'); // la data dell'ultimo fetch è di tutti
    if (name === 'HEAD' && own.length) return note(family, own, 'refs');
    note(family, family.ids, 'refs');
  };

  const observe = (dir: string, kind: Kind, family: Family, own: RepoId[]) => {
    try {
      const watcher = watch(dir, { recursive: kind === 'refs', persistent: false }, (_event, name) => changed(family, kind, own, name === null ? null : name.toString()));
      // Cartella eliminata o troppi file: si segnala, così chi ha creato l'osservatore può riaprirlo; il server non cade.
      watcher.on('error', () => { broken = true; watcher.close(); });
      watchers.push(watcher);
    } catch { broken = true; }
  };

  const ready = (async () => {
    const found = await Promise.all(repos.map(async (repo) => {
      try { return { id: repo.id, ...(await repoPaths(repo.path)) }; } catch { return null; }
    }));
    if (closed) return;
    const known = found.filter((f) => f !== null);
    for (const commonDir of new Set(known.map((f) => f.commonDir))) {
      const members = known.filter((f) => f.commonDir === commonDir);
      const family: Family = { commonDir, ids: members.map((f) => f.id), worktrees: worktreeNames(commonDir), pending: new Map(), check: false, timer: undefined };
      families.push(family);
      // Lo stesso percorso può servire più repository: si osserva una volta e si avvisano tutti.
      for (const dir of new Set([commonDir, ...members.map((f) => f.gitDir)])) observe(dir, 'gitdir', family, members.filter((f) => f.gitDir === dir).map((f) => f.id));
      // refs esiste sempre, mentre refs/remotes può nascere dopo l'avvio (git remote add, primo push).
      observe(join(commonDir, 'refs'), 'refs', family, []);
      // C'è solo se ci sono worktree: il primo si vede dalla cartella git, gli altri da qui.
      const worktrees = join(commonDir, 'worktrees');
      if (existsSync(worktrees)) observe(worktrees, 'worktrees', family, []);
    }
  })();

  return {
    ready,
    flush() { for (const family of families) if (family.timer !== undefined) flush(family); },
    failed: () => broken,
    close() {
      closed = true;
      for (const w of watchers) w.close();
      for (const family of families) clearTimeout(family.timer);
    },
  };
}
