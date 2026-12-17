import { execFileSync } from 'node:child_process';
import { renameSync, writeFileSync, type FSWatcher } from 'node:fs';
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

    it('uno stash tolto riguarda lo stato di tutti, un tag creato o tolto solo il grafo', async () => {
      const { repo, quiet, watching } = await watched();
      for (const n of [1, 2]) { repo.write('a.txt', `${n}`); repo.git('add', '-A'); repo.git('stash', 'push', '-q'); }
      await quiet();
      for (const which of ['stash@{1}', 'stash@{0}']) {
        repo.git('stash', 'drop', '-q', which);
        expect([which, await quiet()]).toEqual([which, ['main shared', 'wt shared']]);
      }
      repo.git('tag', 'v1');
      expect(await quiet()).toEqual(['main tags', 'wt tags']);
      repo.git('tag', '-d', 'v1');
      expect(await quiet()).toEqual(['main tags', 'wt tags']);
      watching.close();
    }, 15_000);

    it('i file temporanei di git e degli editor non dicono nulla, e uno sconosciuto riguarda solo la cartella in cui sta', async () => {
      const { repo, path, wt, quiet, watching } = await watched();
      const gitDir = wt('rev-parse', '--absolute-git-dir').toString().trim();
      for (const name of ['COMMIT_EDITMSG', '.COMMIT_EDITMSG.swp', '.COMMIT_EDITMSG.swx', '4913', 'COMMIT_EDITMSG~', '#COMMIT_EDITMSG#', '.#COMMIT_EDITMSG', 'index.stash.4242', '.DS_Store', 'TAG_EDITMSG']) {
        writeFileSync(join(gitDir, name), 'x');
      }
      expect(await quiet()).toEqual([]);
      writeFileSync(join(gitDir, 'uno-strumento'), 'x');
      expect(await quiet()).toEqual(['wt index']);
      repo.git('worktree', 'lock', path);
      expect(await quiet()).toEqual(['wt index']);
      writeFileSync(join(repo.path, '.git', 'config.worktree'), '');
      expect(await quiet()).toEqual(['main refs', 'wt refs']);
      watching.close();
    }, 15_000);

    it('uno stash cambia i file solo dove è fatto', async () => {
      const { path, wt, quiet, watching } = await watched();
      writeFileSync(join(path, 'b.txt'), '1');
      wt('add', '-A');
      await quiet();
      wt('stash', 'push', '-q');
      expect(new Set(await quiet())).toEqual(new Set(['main shared', 'wt refs']));
      wt('stash', 'pop', '-q');
      expect(new Set(await quiet())).toEqual(new Set(['main shared', 'wt refs']));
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

    it('un worktree che git sta ancora creando quando si apre l\'osservatore si segue appena è pronto', async () => {
      const { repo, path, wt, watching: first } = await watched();
      first.close();
      const aside = join(path, '..', 'messo-da-parte');
      renameSync(join(path, '.git'), aside);
      const seen: string[] = [];
      const base = { name: 'x', folder: '.', favorite: false };
      const watching = watchRepos([{ ...base, id: 'main', path: repo.path, main: null }, { ...base, id: 'wt', path, main: 'main' }], (id, what) => seen.push(`${id} ${what}`));
      await watching.ready;
      renameSync(aside, join(path, '.git'));
      // Di quello che è successo nel frattempo non si sa nulla.
      await vi.waitFor(() => expect(seen).toContain('wt refs'), { timeout: 4_000 });
      await new Promise((ok) => setTimeout(ok, 500));
      seen.length = 0;
      writeFileSync(join(path, 'b.txt'), '1');
      wt('add', '-A');
      await vi.waitFor(() => expect(seen).toEqual(['wt index']), { timeout: 2_000 });
      watching.close();
    }, 15_000);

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
