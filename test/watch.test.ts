import { execFileSync } from 'node:child_process';
import { writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RepoInfo } from '../shared/api';
import { cleanupFixtures, makeRepo } from './fixtures';

const created: FSWatcher[] = [];
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, watch: ((...args: Parameters<typeof original.watch>) => {
    const watcher = original.watch(...args);
    created.push(watcher);
    return watcher;
  }) as typeof original.watch };
});

const { watchRepos } = await import('../server/watch');

beforeAll(async () => { await makeRepo(); });
afterAll(() => cleanupFixtures());

describe('osservatore', () => {
  it('un errore di un osservatore non fa cadere il processo e si segnala come guasto', async () => {
    const repo = await makeRepo();
    const info: RepoInfo = { id: 'r1', name: 'x', folder: '.', path: repo.path, main: null, favorite: false };
    const watching = watchRepos([info], () => {});
    await watching.ready;
    expect(created.length).toBeGreaterThan(0);
    expect(watching.failed()).toBe(false);
    created[0]!.emit('error', new Error('troppi file'));
    expect(watching.failed()).toBe(true);
    watching.close();
  });

  it('un altro worktree su un branch che c\'è già si segnala sul repository principale', async () => {
    const repo = await makeRepo();
    repo.git('branch', 'uno');
    repo.git('branch', 'due');
    // Dal secondo in poi la cartella dei worktree c'è già, e né i riferimenti né la cartella di git cambiano.
    repo.git('worktree', 'add', join(repo.path, '..', 'wt-uno'), 'uno');
    const seen: string[] = [];
    const watching = watchRepos([{ id: 'r1', name: 'x', folder: '.', path: repo.path, main: null, favorite: false }], (id) => seen.push(id));
    await watching.ready;
    await new Promise((ok) => setTimeout(ok, 600)); // gli avvisi di ciò che è successo prima
    seen.length = 0;
    repo.git('worktree', 'add', join(repo.path, '..', 'wt-due'), 'due');
    await vi.waitFor(() => expect(seen).toContain('r1'), { timeout: 3_000 });
    expect(watching.failed()).toBe(false);
    watching.close();
  });

  describe('dice che cosa è cambiato', () => {
    /** Repository con un worktree, e gli avvisi raccolti: "main refs", "wt index"... */
    async function watched() {
      const repo = await makeRepo();
      const path = join(repo.path, '..', 'wt');
      repo.git('worktree', 'add', '-b', 'nel-worktree', path);
      const base = { name: 'x', folder: '.', favorite: false };
      const seen: string[] = [];
      const watching = watchRepos([{ ...base, id: 'main', path: repo.path, main: null }, { ...base, id: 'wt', path, main: 'main' }], (id, what) => seen.push(`${id} ${what}`));
      await watching.ready;
      const quiet = async () => { await new Promise((ok) => setTimeout(ok, 800)); return seen.splice(0).sort(); };
      await quiet();
      const wt = (...args: string[]) => execFileSync('git', args, { cwd: path, stdio: 'pipe' });
      return { repo, path, wt, quiet, watching };
    }

    it('git add: solo l\'indice, e solo del repository in cui è fatto', async () => {
      const { repo, path, wt, quiet, watching } = await watched();
      repo.write('a.txt', '1');
      repo.git('add', '-A');
      expect(await quiet()).toEqual(['main index']);
      writeFileSync(join(path, 'b.txt'), '1');
      wt('add', '-A');
      expect(await quiet()).toEqual(['wt index']);
      watching.close();
    });

    it('un commit cambia i riferimenti anche se l\'indice si scrive prima, e riguarda tutti i worktree ma non il loro elenco', async () => {
      const { repo, path, wt, quiet, watching } = await watched();
      repo.commit('nel principale');
      // Chi non ha fatto il commit sa che sono cambiati solo i riferimenti in comune: i suoi file no.
      expect(new Set(await quiet())).toEqual(new Set(['main refs', 'wt shared']));
      writeFileSync(join(path, 'b.txt'), '1');
      wt('add', '-A');
      wt('commit', '-q', '-m', 'nel worktree');
      expect(new Set(await quiet())).toEqual(new Set(['main shared', 'wt refs']));
      watching.close();
    });

    it('cambio di branch e configurazione riguardano anche i file, un fetch o packed-refs solo i riferimenti', async () => {
      const { repo, wt, quiet, watching } = await watched();
      repo.git('switch', '-q', '-c', 'altro');
      expect(await quiet()).toContain('main refs');
      wt('switch', '-q', '--detach');
      expect(await quiet()).toContain('wt refs');
      repo.git('config', 'branch.altro.description', 'x');
      expect(await quiet()).toEqual(['main refs', 'wt refs']);
      repo.git('pack-refs', '--all');
      expect(new Set(await quiet())).toEqual(new Set(['main shared', 'wt shared']));
      repo.git('update-ref', 'refs/remotes/origin/x', 'HEAD');
      expect(await quiet()).toEqual(['main shared', 'wt shared']);
      writeFileSync(join(repo.path, '.git', 'FETCH_HEAD'), 'x');
      expect(await quiet()).toEqual(['main shared', 'wt shared']);
      watching.close();
    }, 15_000);

    it('l\'elenco dei worktree cambia quando se ne aggiunge, sposta o toglie uno', async () => {
      const { repo, path, quiet, watching } = await watched();
      repo.git('worktree', 'add', '-b', 'terzo', `${path}-3`);
      expect(await quiet()).toContain('main worktrees');
      repo.git('worktree', 'move', path, `${path}-spostato`);
      expect(await quiet()).toContain('main worktrees');
      repo.git('worktree', 'remove', `${path}-3`);
      expect(await quiet()).toContain('main worktrees');
      watching.close();
    });

    it('il primo worktree di un repository si vede', async () => {
      const repo = await makeRepo();
      const seen: string[] = [];
      const watching = watchRepos([{ id: 'main', name: 'x', folder: '.', path: repo.path, main: null, favorite: false }], (id, what) => seen.push(`${id} ${what}`));
      await watching.ready;
      await new Promise((ok) => setTimeout(ok, 600));
      repo.git('worktree', 'add', '-b', 'primo', join(repo.path, '..', 'primo'));
      await vi.waitFor(() => expect(seen).toContain('main worktrees'), { timeout: 3_000 });
      watching.close();
    });

    it('chi sostituisce l\'osservatore può avere subito gli avvisi ancora da dare', async () => {
      const { repo, watching } = await watched();
      const seen: string[] = [];
      const other = watchRepos([{ id: 'main', name: 'x', folder: '.', path: repo.path, main: null, favorite: false }], (id, what) => seen.push(`${id} ${what}`));
      await other.ready;
      await new Promise((ok) => setTimeout(ok, 800));
      seen.length = 0;
      repo.commit('poco prima');
      await new Promise((ok) => setTimeout(ok, 150));
      other.flush();
      other.close();
      expect(seen).toEqual(['main refs']);
      watching.close();
    });
  });
});
