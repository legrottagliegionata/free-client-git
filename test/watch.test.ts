import type { FSWatcher } from 'node:fs';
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
});
