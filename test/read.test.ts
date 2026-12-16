import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RepoInfo } from '../shared/api';
import { readCommit, readDiff, readLog, readRefs, readStatus } from '../server/git/read';
import { repoId } from '../server/workspace/discover';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

afterAll(cleanupFixtures);

async function info(repo: TestRepo): Promise<RepoInfo> {
  return { id: await repoId(repo.path), name: 'work', folder: '', path: repo.path, main: null, favorite: false };
}

describe('letture', () => {
  it('legge branch, ahead, behind, stash e file', async () => {
    const repo = await makeRepo({ remote: true });
    repo.commit('locale');
    repo.git('clone', '--quiet', repo.remote!, join(repo.path, '..', 'altro'));
    const other = join(repo.path, '..', 'altro');
    const run = (...a: string[]) => repo.git('-C', other, '-c', 'user.name=A', '-c', 'user.email=a@example.com', '-c', 'commit.gpgsign=false', ...a);
    writeFileSync(join(other, 'remoto.txt'), 'r');
    run('add', '-A'); run('commit', '-m', 'remoto'); run('push', '--quiet');
    repo.git('fetch', '--quiet');
    repo.commit('aggiunta', { 'vecchio.txt': 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n' });
    repo.git('mv', 'vecchio.txt', 'nuovo.txt');
    repo.write('README.md', 'modificato\n');
    repo.write('nuovo-file.txt', 'x');
    repo.write('nuovo.txt', 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n');
    repo.write('sporco.txt', 's');
    repo.git('add', 'sporco.txt');
    repo.write('sporco.txt', 's2');
    repo.git('stash', 'push', '--quiet', '-m', 'uno');
    repo.write('README.md', 'ancora\n');

    const status = await readStatus(await info(repo));
    expect(status.branch).toBe('main');
    expect(status.upstream).toBe('origin/main');
    expect(status.ahead).toBe(2);
    expect(status.behind).toBe(1);
    expect(status.stash).toBe(1);
    expect(status.hasRemote).toBe(true);
    expect(status.head).toBe(repo.git('rev-parse', 'HEAD').trim());
    expect(status.files).toContainEqual({ path: 'README.md', index: '.', worktree: 'M' });
    expect(status.files).toContainEqual({ path: 'nuovo-file.txt', index: '?', worktree: '?' });
  });

  it('segnala un file rinominato', async () => {
    const repo = await makeRepo();
    repo.commit('aggiunta', { 'vecchio.txt': 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n' });
    repo.git('mv', 'vecchio.txt', 'nuovo.txt');
    const status = await readStatus(await info(repo));
    expect(status.files).toEqual([{ path: 'nuovo.txt', old: 'vecchio.txt', index: 'R', worktree: '.' }]);
  });

  it('HEAD staccato', async () => {
    const repo = await makeRepo();
    const sha = repo.commit('secondo');
    repo.git('checkout', '--quiet', '--detach');
    const status = await readStatus(await info(repo));
    expect(status.branch).toBeNull();
    expect(status.head).toBe(sha);
  });

  it('repository senza commit', async () => {
    const repo = await makeRepo({ empty: true });
    repo.write('a.txt', 'a');
    const status = await readStatus(await info(repo));
    expect(status.head).toBeNull();
    expect(status.branch).toBe('main');
    expect(status.files).toEqual([{ path: 'a.txt', index: '?', worktree: '?' }]);
    expect(await readLog(repo.path, { ref: null, skip: 0, limit: 10 })).toEqual({ commits: [], more: false });
    expect(await readRefs(repo.path)).toEqual([]);
  });

  it('repository senza remoto', async () => {
    const repo = await makeRepo();
    const status = await readStatus(await info(repo));
    expect(status.hasRemote).toBe(false);
    expect(status.upstream).toBeNull();
    expect(status.lastFetch).toBeNull();
  });

  it('legge la data dell\'ultimo fetch', async () => {
    const repo = await makeRepo({ remote: true });
    repo.git('fetch', '--quiet');
    const status = await readStatus(await info(repo));
    expect(status.lastFetch).toBeGreaterThan(Date.now() - 60_000);
  });

  it('riconosce rebase, merge, cherry-pick e revert in sospeso', async () => {
    const make = async () => {
      const repo = await makeRepo();
      repo.commit('base', { 'f.txt': 'base\n' });
      repo.git('checkout', '--quiet', '-b', 'altro');
      const altro = repo.commit('altro', { 'f.txt': 'altro\n' });
      repo.git('checkout', '--quiet', 'main');
      repo.commit('principale', { 'f.txt': 'principale\n' });
      return { repo, altro };
    };
    const attempt = (repo: TestRepo, ...args: string[]) => { try { repo.git(...args); } catch { /* il conflitto è voluto */ } };

    let t = await make();
    attempt(t.repo, 'merge', 'altro');
    expect((await readStatus(await info(t.repo))).pending).toBe('merge');

    t = await make();
    attempt(t.repo, 'cherry-pick', t.altro);
    expect((await readStatus(await info(t.repo))).pending).toBe('cherry-pick');

    t = await make();
    attempt(t.repo, 'revert', '--no-edit', 'HEAD~1');
    expect((await readStatus(await info(t.repo))).pending).toBe('revert');

    t = await make();
    attempt(t.repo, 'rebase', 'altro');
    const status = await readStatus(await info(t.repo));
    expect(status.pending).toBe('rebase');
    expect(status.branch).toBeNull();

    t = await make();
    expect((await readStatus(await info(t.repo))).pending).toBeNull();
  });

  it('branch e tag con lo stesso nome "1.1.0" restano distinti', async () => {
    const repo = await makeRepo();
    repo.git('branch', '1.1.0');
    repo.git('tag', '-a', '-m', 'versione', '1.1.0');
    const refs = await readRefs(repo.path);
    const names = refs.map((r) => r.ref);
    expect(names).toContain('refs/heads/1.1.0');
    expect(names).toContain('refs/tags/1.1.0');
    const head = repo.git('rev-parse', 'HEAD').trim();
    expect(refs.find((r) => r.ref === 'refs/tags/1.1.0')!.sha).toBe(head); // il tag annotato punta al commit
    const log = await readLog(repo.path, { ref: null, skip: 0, limit: 10 });
    expect(log.commits[0]!.refs).toEqual(expect.arrayContaining(['refs/heads/1.1.0', 'refs/tags/1.1.0', 'refs/heads/main']));
  });

  it('legge upstream, ahead, behind e upstream scomparso', async () => {
    const repo = await makeRepo({ remote: true });
    repo.commit('locale');
    repo.git('branch', 'effimero');
    repo.git('push', '--quiet', 'origin', 'effimero');
    repo.git('branch', '--set-upstream-to=origin/effimero', 'effimero');
    repo.git('push', '--quiet', 'origin', '--delete', 'effimero');
    repo.git('fetch', '--quiet', '--prune');
    const refs = await readRefs(repo.path);
    const main = refs.find((r) => r.ref === 'refs/heads/main')!;
    expect(main).toMatchObject({ upstream: 'refs/remotes/origin/main', gone: false, ahead: 1, behind: 0 });
    expect(refs.find((r) => r.ref === 'refs/heads/effimero')).toMatchObject({ gone: true, ahead: 0, behind: 0 });
    expect(refs.some((r) => r.ref === 'refs/remotes/origin/main')).toBe(true);
    expect(refs.some((r) => /^refs\/remotes\/[^/]+\/HEAD$/.test(r.ref))).toBe(false);
  });

  it('pagina il log e limita a un riferimento', async () => {
    const repo = await makeRepo();
    for (let i = 0; i < 5; i++) repo.commit(`c${i}`);
    repo.git('checkout', '--quiet', '-b', 'f');
    repo.commit('solo-f');
    repo.git('checkout', '--quiet', 'main');
    const first = await readLog(repo.path, { ref: 'refs/heads/main', skip: 0, limit: 3 });
    expect(first.commits.map((c) => c.subject)).toEqual(['c4', 'c3', 'c2']);
    expect(first.more).toBe(true);
    const rest = await readLog(repo.path, { ref: 'refs/heads/main', skip: 3, limit: 10 });
    expect(rest.commits.map((c) => c.subject)).toEqual(['c1', 'c0', 'iniziale']);
    expect(rest.more).toBe(false);
    const all = await readLog(repo.path, { ref: null, skip: 0, limit: 50 });
    expect(all.commits.map((c) => c.subject)).toContain('solo-f');
    expect(all.commits[0]!.parents).toHaveLength(1);
    expect(all.commits.at(-1)!.parents).toEqual([]);
  });

  it('un merge mostra i file rispetto al primo genitore', async () => {
    const repo = await makeRepo();
    repo.git('checkout', '--quiet', '-b', 'f');
    repo.commit('su-f', { 'da-f.txt': 'f\n' });
    repo.git('checkout', '--quiet', 'main');
    repo.commit('su-main', { 'da-main.txt': 'm\n' });
    repo.git('merge', '--no-ff', '--quiet', '-m', 'unione', 'f');
    const sha = repo.git('rev-parse', 'HEAD').trim();
    const commit = await readCommit(repo.path, sha);
    expect(commit.body).toBe('unione');
    expect(commit.files).toEqual([{ code: 'A', path: 'da-f.txt' }]);
    const diff = await readDiff(repo.path, { sha }, { path: 'da-f.txt' });
    expect(diff.hunks).toHaveLength(1);
  });

  it('elenca i file di un commit con rinomina', async () => {
    const repo = await makeRepo();
    repo.commit('a', { 'vecchio.txt': 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n' });
    repo.git('mv', 'vecchio.txt', 'nuovo.txt');
    repo.git('commit', '-q', '-m', 'rinomina');
    const commit = await readCommit(repo.path, repo.git('rev-parse', 'HEAD').trim());
    expect(commit.files).toEqual([{ code: 'R', old: 'vecchio.txt', path: 'nuovo.txt' }]);
    const diff = await readDiff(repo.path, { sha: 'HEAD' }, { path: 'nuovo.txt', old: 'vecchio.txt' });
    expect(diff.hunks).toEqual([]);
    expect(diff.binary).toBe(false);
    expect(diff.header).toContain('rename from vecchio.txt');
  });

  it('diff di un file nuovo non tracciato', async () => {
    const repo = await makeRepo();
    repo.write('nuovo.txt', 'uno\r\ndue\ntre');
    const diff = await readDiff(repo.path, { staged: false }, { path: 'nuovo.txt' });
    expect(diff.binary).toBe(false);
    expect(diff.hunks).toHaveLength(1);
    const body = diff.hunks[0]!.lines.filter((l) => !l.startsWith('\\'));
    expect(body.every((l) => l.startsWith('+'))).toBe(true);
    expect(body).toEqual(['+uno\r', '+due', '+tre']);
    expect(diff.hunks[0]!.lines.at(-1)).toBe('\\ No newline at end of file');
    expect(diff.hunks[0]!.header).toBe('@@ -0,0 +1,3 @@');
    expect(repo.git('status', '--porcelain')).toContain('?? nuovo.txt'); // l'index non è stato toccato
  });

  it('conserva ogni riga dei hunk e i nomi insoliti', async () => {
    const repo = await makeRepo();
    const names = ['con spazio.txt', 'àccento.txt', '-trattino.txt', 'a[1].txt', 'a\nb.txt'];
    for (const name of names) repo.write(name, 'uno\r\ndue');
    repo.git('add', '-A');
    repo.git('commit', '-q', '-m', 'insoliti');
    for (const name of names) repo.write(name, 'uno\r\ndue modificato\ntre\n');
    for (const name of names) {
      const unstaged = await readDiff(repo.path, { staged: false }, { path: name });
      expect(unstaged.hunks, name).toHaveLength(1);
      expect(unstaged.hunks[0]!.lines).toEqual([' uno\r', '-due', '\\ No newline at end of file', '+due modificato', '+tre']);
    }
    repo.git('add', '-A');
    const staged = await readDiff(repo.path, { staged: true }, { path: '-trattino.txt' });
    expect(staged.hunks[0]!.lines).toContain('+tre');
  });

  it('un file binario non ha hunk', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.path, 'b.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
    repo.git('add', 'b.bin');
    repo.git('commit', '-q', '-m', 'bin');
    writeFileSync(join(repo.path, 'b.bin'), Buffer.from([0, 9, 9]));
    const diff = await readDiff(repo.path, { staged: false }, { path: 'b.bin' });
    expect(diff).toMatchObject({ binary: true, hunks: [] });
    writeFileSync(join(repo.path, 'nuovo.bin'), Buffer.from([0, 1, 2]));
    expect(await readDiff(repo.path, { staged: false }, { path: 'nuovo.bin' })).toMatchObject({ binary: true, hunks: [] });
  });

  it('un cambio di modalità non è un errore', async () => {
    if (process.platform === 'win32') return;
    const repo = await makeRepo();
    repo.git('update-index', '--chmod=+x', 'README.md');
    const diff = await readDiff(repo.path, { staged: true }, { path: 'README.md' });
    expect(diff.hunks).toEqual([]);
    expect(diff.binary).toBe(false);
    expect(diff.header).toContain('new mode 100755');
  });

  it('un diff oltre 300.000 caratteri è troncato', async () => {
    const repo = await makeRepo();
    const lines = Array.from({ length: 12_000 }, (_, i) => `riga numero ${i} con un po' di testo`);
    repo.write('grande.txt', lines.join('\n') + '\n');
    repo.git('add', 'grande.txt');
    repo.git('commit', '-q', '-m', 'grande');
    // 240 modifiche distanti tra loro: 240 hunk, in tutto ben oltre il limite
    repo.write('grande.txt', lines.map((l, i) => (i % 50 === 0 ? `${l} MODIFICATA ${'x'.repeat(1000)}` : l)).join('\n') + '\n');
    const diff = await readDiff(repo.path, { staged: false }, { path: 'grande.txt' });
    expect(diff.truncated).toBe(true);
    expect(diff.hunks.length).toBeGreaterThan(0);
    expect(diff.hunks.length).toBeLessThan(240);
    expect(diff.digest).toMatch(/^[0-9a-f]{64}$/);
    const size = diff.header.length + diff.hunks.reduce((n, h) => n + h.header.length + h.lines.reduce((m, l) => m + l.length + 1, 1), 0);
    expect(size).toBeLessThanOrEqual(300_000);
    // solo hunk interi: ogni hunk mantenuto ha tante righe quante dichiara
    for (const h of diff.hunks) {
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(h.header)!;
      const old = Number(m[1] ?? 1); const now = Number(m[2] ?? 1);
      expect(h.lines.filter((l) => l[0] === ' ' || l[0] === '-').length).toBe(old);
      expect(h.lines.filter((l) => l[0] === ' ' || l[0] === '+').length).toBe(now);
    }
  });

  it('nessuna lettura modifica l\'index', async () => {
    const repo = await makeRepo({ remote: true });
    repo.commit('uno', { 'tracciato.txt': 'a\n' });
    repo.write('tracciato.txt', 'a\n'); // contenuto uguale, ma l'mtime sta per cambiare
    const index = join(repo.path, '.git', 'index');
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(repo.path, 'tracciato.txt'), old, old);
    const before = statSync(index).mtimeMs;
    const content = readFileSync(index);

    const sha = repo.git('rev-parse', 'HEAD').trim();
    await readStatus(await info(repo));
    await readRefs(repo.path);
    await readLog(repo.path, { ref: null, skip: 0, limit: 10 });
    await readCommit(repo.path, sha);
    await readDiff(repo.path, { staged: false }, { path: 'tracciato.txt' });
    await readDiff(repo.path, { staged: true }, { path: 'tracciato.txt' });
    await readDiff(repo.path, { sha }, { path: 'tracciato.txt' });

    expect(statSync(index).mtimeMs).toBe(before);
    expect(readFileSync(index).equals(content)).toBe(true);
    expect(existsSync(join(repo.path, '.git', 'index.lock'))).toBe(false);
  });
});
