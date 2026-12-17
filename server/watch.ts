import { existsSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { ChangeKind, RepoId, RepoInfo } from '../shared/api';
import { both } from '../shared/change';
import { repoPaths } from './workspace/discover';

const GROUP_MS = 300;
const RETRY_MS = 1_000;
const RETRIES = 5;
const IGNORED = new Set(['objects', 'logs', 'gc.pid', 'gc.log']);
// File di passaggio di git e degli editor che scrivono i messaggi: il testo in corso, .COMMIT_EDITMSG.swp, 4913 di vim, index.stash.<pid>.
const TEMPORARY = /^\.|^#|~$|^\d+$|_EDITMSG$|^index\./;

/** Che cosa cambia per ogni voce di refs; le altre non interessano a nessuno. */
const REFS = new Map<string, ChangeKind>([['heads', 'shared'], ['remotes', 'shared'], ['stash', 'shared'], ['tags', 'tags']]);

// Nella cartella git: ciò che cambia solo i riferimenti in comune, come un fetch, e ciò che può cambiare lo stato dei file di ognuno.
// Tutto il resto, dall'indice a un'operazione in sospeso a ciò che non si conosce, riguarda al più la cartella in cui sta.
const SHARED = new Set(['FETCH_HEAD', 'packed-refs', 'packed-refs.new', 'refs', 'reftable', 'shallow']);
const EVERYONE = new Set(['config', 'config.worktree', 'info']);

type Kind = 'gitdir' | 'refs' | 'worktrees';

// Un nome di branch può essere "logs/y": le cartelle da ignorare valgono solo nella cartella git, non dentro refs.
function ignored(kind: Kind, name: string | null): boolean {
  if (name === null) return false;
  if (name.endsWith('.lock')) return true;
  const first = name.split(/[\\/]/)[0]!;
  return kind === 'gitdir' ? IGNORED.has(first) || TEMPORARY.test(first) : kind === 'refs' && !REFS.has(first);
}

function worktreeNames(commonDir: string): string {
  try { return readdirSync(join(commonDir, 'worktrees')).sort().join('/'); } catch { return ''; }
}

/** Un repository principale con i suoi worktree: condividono la cartella comune di git, e quindi i riferimenti. */
interface Family {
  commonDir: string;
  ids: RepoId[];
  /** Di chi è ogni cartella git. */
  own: Map<string, RepoId[]>;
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
 * Segue la cartella git di ogni repository e di ogni worktree (senza scendere), l'elenco dei worktree, e i riferimenti: branch, branch remoti, tag e stash.
 * Le modifiche ravvicinate dello stesso repository diventano una notifica sola, che le comprende tutte.
 * onChange riceve anche tutti quelli che hanno in comune i riferimenti: un cambiamento dell'elenco dei worktree si segnala su uno solo di loro.
 * `ready` si risolve quando gli osservatori sono attivi.
 */
export function watchRepos(repos: RepoInfo[], onChange: (id: RepoId, what: ChangeKind, family: readonly RepoId[]) => void): Watching {
  const watchers: FSWatcher[] = [];
  const families: Family[] = [];
  const retries = new Set<NodeJS.Timeout>();
  let closed = false;
  let broken = false;

  const flush = (family: Family) => {
    clearTimeout(family.timer);
    family.timer = undefined;
    if (family.check) {
      family.check = false;
      const now = worktreeNames(family.commonDir);
      // Alcuni sistemi segnalano la cartella dei worktree anche quando cambia solo il contenuto di uno di essi.
      if (now !== family.worktrees) family.pending.set(family.ids[0]!, 'worktrees');
      family.worktrees = now;
    }
    const pending = [...family.pending];
    family.pending.clear();
    if (!closed) for (const [id, what] of pending) onChange(id, what, family.ids);
  };

  const note = (family: Family, ids: RepoId[], what: ChangeKind | null) => {
    if (closed) return;
    if (what === null) family.check = true;
    else for (const id of ids) family.pending.set(id, both(family.pending.get(id), what));
    family.timer ??= setTimeout(() => flush(family), GROUP_MS);
  };

  /** own: il repository di cui questa è la cartella git; nessuno se è solo quella comune di worktree il cui principale non si segue. */
  const changed = (family: Family, kind: Kind, own: RepoId[], name: string | null) => {
    if (ignored(kind, name)) return;
    if (kind === 'refs') return note(family, family.ids, name === null ? 'shared' : REFS.get(name.split(/[\\/]/)[0]!)!);
    if (kind === 'worktrees' || name === 'worktrees') return note(family, [], null);
    if (name === null) { note(family, family.ids, 'refs'); return note(family, [], null); }
    if (name === 'gitdir') return note(family, [family.ids[0]!], 'worktrees'); // dice dov'è la cartella di un worktree
    if (SHARED.has(name)) return note(family, family.ids, 'shared');
    if (EVERYONE.has(name)) return note(family, family.ids, 'refs');
    // HEAD dice anche quale branch è in uso, che si vede nei ticket.
    if (name === 'HEAD') return note(family, own.length ? own : family.ids, 'refs');
    note(family, own, 'index');
  };

  const observe = (dir: string, kind: Kind, family: Family) => {
    try {
      const watcher = watch(dir, { recursive: kind === 'refs', persistent: false }, (_event, name) => changed(family, kind, family.own.get(dir) ?? [], name === null ? null : name.toString()));
      // Cartella eliminata o troppi file: si segnala, così chi ha creato l'osservatore può riaprirlo; il server non cade.
      watcher.on('error', () => { broken = true; watcher.close(); });
      watchers.push(watcher);
    } catch { broken = true; }
  };

  const follow = (id: RepoId, { gitDir, commonDir }: { gitDir: string; commonDir: string }): Family => {
    let family = families.find((f) => f.commonDir === commonDir);
    if (!family) {
      family = { commonDir, ids: [], worktrees: worktreeNames(commonDir), pending: new Map(), check: false, timer: undefined, own: new Map() };
      families.push(family);
      observe(commonDir, 'gitdir', family);
      // refs esiste sempre, mentre refs/remotes può nascere dopo l'avvio (git remote add, primo push).
      observe(join(commonDir, 'refs'), 'refs', family);
      // C'è solo se ci sono worktree: il primo si vede dalla cartella git, gli altri da qui.
      const worktrees = join(commonDir, 'worktrees');
      if (existsSync(worktrees)) observe(worktrees, 'worktrees', family);
    }
    family.ids.push(id);
    // Lo stesso percorso può servire più repository: si osserva una volta e si avvisano tutti.
    const own = family.own.get(gitDir);
    family.own.set(gitDir, [...(own ?? []), id]);
    if (!own && gitDir !== commonDir) observe(gitDir, 'gitdir', family);
    return family;
  };

  /** Un worktree che git sta ancora creando non ha tutti i suoi file: si riprova, altrimenti non lo si seguirebbe più. */
  const later = (repo: RepoInfo, tries: number) => {
    const timer = setTimeout(async () => {
      retries.delete(timer);
      try {
        const paths = await repoPaths(repo.path);
        if (!closed) note(follow(repo.id, paths), [repo.id], 'refs');
      } catch { if (!closed && tries > 1) later(repo, tries - 1); }
    }, RETRY_MS);
    retries.add(timer);
  };

  const ready = (async () => {
    const found = await Promise.all(repos.map(async (repo) => ({ repo, paths: await repoPaths(repo.path).catch(() => null) })));
    if (closed) return;
    for (const { repo, paths } of found) if (paths) follow(repo.id, paths); else later(repo, RETRIES);
  })();

  return {
    ready,
    flush() { for (const family of families) if (family.timer !== undefined) flush(family); },
    failed: () => broken,
    close() {
      closed = true;
      for (const w of watchers) w.close();
      for (const timer of [...families.map((f) => f.timer), ...retries]) clearTimeout(timer);
    },
  };
}
