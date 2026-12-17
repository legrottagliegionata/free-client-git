import { existsSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { RepoId, RepoInfo } from '../shared/api';
import { repoPaths } from './workspace/discover';

const GROUP_MS = 300;
const IGNORED_DIRS = new Set(['objects', 'logs']);

const REF_FOLDERS = new Set(['heads', 'remotes']);

type Kind = 'gitdir' | 'refs' | 'worktrees';

// Un nome di branch può essere "logs/y": le cartelle da ignorare valgono solo nella cartella git, non dentro refs.
function ignored(kind: Kind, name: string | Buffer | null): boolean {
  if (name === null) return false;
  const text = name.toString();
  if (text.endsWith('.lock')) return true;
  const first = text.split(/[\\/]/)[0]!;
  return kind === 'gitdir' ? IGNORED_DIRS.has(first) : kind === 'refs' && !REF_FOLDERS.has(first);
}

/**
 * Segue la cartella git di ogni repository e di ogni worktree (senza scendere), l'elenco dei worktree, e i riferimenti in refs/heads e refs/remotes.
 * Le modifiche ravvicinate dello stesso repository diventano una notifica sola.
 * `ready` si risolve quando gli osservatori sono attivi.
 */
export function watchRepos(repos: RepoInfo[], onChange: (id: RepoId) => void): { close(): void; ready: Promise<void>; failed(): boolean } {
  const watchers: FSWatcher[] = [];
  const timers = new Map<RepoId, NodeJS.Timeout>();
  let closed = false;
  let broken = false;

  const notify = (ids: RepoId[]) => {
    for (const id of ids) {
      if (closed || timers.has(id)) continue;
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        if (!closed) onChange(id);
      }, GROUP_MS));
    }
  };

  const observe = (dir: string, kind: Kind, ids: RepoId[]) => {
    try {
      const watcher = watch(dir, { recursive: kind === 'refs', persistent: false }, (_event, name) => { if (!ignored(kind, name)) notify(ids); });
      // Cartella eliminata o troppi file: si segnala, così chi ha creato l'osservatore può riaprirlo; il server non cade.
      watcher.on('error', () => { broken = true; watcher.close(); });
      watchers.push(watcher);
    } catch { broken = true; }
  };

  const ready = (async () => {
    // Lo stesso percorso può servire più repository (worktree collegati): si osserva una volta e si avvisano tutti.
    const dirs = new Map<string, { kind: Kind; ids: Set<RepoId> }>();
    const add = (dir: string, kind: Kind, id: RepoId) => {
      const entry = dirs.get(`${kind}:${dir}`) ?? { kind, ids: new Set() };
      entry.ids.add(id);
      dirs.set(`${kind}:${dir}`, entry);
    };
    const found = await Promise.all(repos.map(async (repo) => {
      try { return { repo, ...(await repoPaths(repo.path)) }; } catch { return null; }
    }));
    const byCommon = new Map<string, RepoId[]>();
    for (const f of found) if (f) byCommon.set(f.commonDir, [...(byCommon.get(f.commonDir) ?? []), f.repo.id]);
    for (const f of found) {
      if (!f) continue;
      add(f.gitDir, 'gitdir', f.repo.id);
      // refs esiste sempre, mentre refs/remotes può nascere dopo l'avvio (git remote add, primo push).
      for (const id of byCommon.get(f.commonDir) ?? []) {
        add(f.commonDir, 'gitdir', id);
        add(join(f.commonDir, 'refs'), 'refs', id);
        // C'è solo se ci sono worktree: il primo si vede dalla cartella git, gli altri da qui.
        const worktrees = join(f.commonDir, 'worktrees');
        if (existsSync(worktrees)) add(worktrees, 'worktrees', id);
      }
    }
    if (closed) return;
    for (const [key, { kind, ids }] of dirs) observe(key.slice(key.indexOf(':') + 1), kind, [...ids]);
  })();

  return {
    ready,
    failed: () => broken,
    close() {
      closed = true;
      for (const w of watchers) w.close();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
