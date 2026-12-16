import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { RepoId, RepoInfo } from '../shared/api';
import { repoPaths } from './workspace/discover';

const GROUP_MS = 300;
const IGNORED_DIRS = new Set(['objects', 'logs']);

const ignored = (name: string | Buffer | null) => {
  if (name === null) return false;
  const first = name.toString().split(/[\\/]/)[0]!;
  return IGNORED_DIRS.has(first) || name.toString().endsWith('.lock');
};

/**
 * Segue la cartella git di ogni repository e di ogni worktree (senza scendere), e i riferimenti in refs/heads e refs/remotes.
 * Le modifiche ravvicinate dello stesso repository diventano una notifica sola.
 * `ready` si risolve quando gli osservatori sono attivi.
 */
export function watchRepos(repos: RepoInfo[], onChange: (id: RepoId) => void): { close(): void; ready: Promise<void> } {
  const watchers: FSWatcher[] = [];
  const timers = new Map<RepoId, NodeJS.Timeout>();
  let closed = false;

  const notify = (ids: RepoId[]) => {
    for (const id of ids) {
      if (closed || timers.has(id)) continue;
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        if (!closed) onChange(id);
      }, GROUP_MS));
    }
  };

  const observe = (dir: string, recursive: boolean, ids: RepoId[]) => {
    try {
      const watcher = watch(dir, { recursive, persistent: false }, (_event, name) => { if (!ignored(name)) notify(ids); });
      // Cartella eliminata o troppi file: quel repository smette di notificare, il server no.
      watcher.on('error', () => watcher.close());
      watchers.push(watcher);
    } catch { /* cartella assente o non osservabile */ }
  };

  const ready = (async () => {
    // Lo stesso percorso può servire più repository (worktree collegati): si osserva una volta e si avvisano tutti.
    const dirs = new Map<string, { recursive: boolean; ids: Set<RepoId> }>();
    const add = (dir: string, recursive: boolean, id: RepoId) => {
      const entry = dirs.get(`${recursive}:${dir}`) ?? { recursive, ids: new Set() };
      entry.ids.add(id);
      dirs.set(`${recursive}:${dir}`, entry);
    };
    const found = await Promise.all(repos.map(async (repo) => {
      try { return { repo, ...(await repoPaths(repo.path)) }; } catch { return null; }
    }));
    const byCommon = new Map<string, RepoId[]>();
    for (const f of found) if (f) byCommon.set(f.commonDir, [...(byCommon.get(f.commonDir) ?? []), f.repo.id]);
    for (const f of found) {
      if (!f) continue;
      add(f.gitDir, false, f.repo.id);
      for (const id of byCommon.get(f.commonDir) ?? []) {
        add(f.commonDir, false, id);
        add(join(f.commonDir, 'refs', 'heads'), true, id);
        add(join(f.commonDir, 'refs', 'remotes'), true, id);
      }
    }
    if (closed) return;
    for (const [key, { recursive, ids }] of dirs) observe(key.slice(key.indexOf(':') + 1), recursive, [...ids]);
  })();

  return {
    ready,
    close() {
      closed = true;
      for (const w of watchers) w.close();
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
