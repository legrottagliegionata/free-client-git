import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RepoInfo } from '../shared/api';
import { readCommit, readDiff, readLog, readRefs } from '../server/git/read';
import { repoId } from '../server/workspace/discover';
import { cleanupFixtures, makeRepo, readStatus, type TestRepo } from './fixtures';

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
    repo.commit('aggiunta');
    repo.write('README.md', 'modificato\n');
    repo.git('stash', 'push', '--quiet', '-m', 'uno');
    repo.write('README.md', 'ancora\n');
    repo.write('nuovo-file.txt', 'x');

    const status = await readStatus(await info(repo));
    expect(status.branch).toBe('main');
    expect(status.upstream).toBe('origin/main');
    expect(status.ahead).toBe(2);
    expect(status.behind).toBe(1);
    expect(status.stash).toBe(1);
    expect(status.hasRemote).toBe(true);
    expect(status.head).toBe(repo.git('rev-parse', 'HEAD').trim());
    expect(status.files).toContainEqual({ path: 'README.md', index: '.', worktree: 'M', mark: expect.any(String) });
    expect(status.files).toContainEqual({ path: 'nuovo-file.txt', index: '?', worktree: '?', mark: expect.any(String) });
  });

  it('segnala un file rinominato', async () => {
    const repo = await makeRepo();
    repo.commit('aggiunta', { 'vecchio.txt': 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n' });
    repo.git('mv', 'vecchio.txt', 'nuovo.txt');
    const status = await readStatus(await info(repo));
    expect(status.files).toEqual([{ path: 'nuovo.txt', old: 'vecchio.txt', index: 'R', worktree: '.', mark: expect.any(String) }]);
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
    expect(status.files).toEqual([{ path: 'a.txt', index: '?', worktree: '?', mark: expect.any(String) }]);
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
    expect(commit.files).toEqual([{ code: 'A', path: 'da-f.txt', added: 1, removed: 0 }]);
    const diff = await readDiff(repo.path, { sha }, { path: 'da-f.txt' });
    expect(diff.hunks).toHaveLength(1);
  });

  it('elenca i file di un commit con rinomina', async () => {
    const repo = await makeRepo();
    repo.commit('a', { 'vecchio.txt': 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\n' });
    repo.git('mv', 'vecchio.txt', 'nuovo.txt');
    repo.git('commit', '-q', '-m', 'rinomina');
    const commit = await readCommit(repo.path, repo.git('rev-parse', 'HEAD').trim());
    expect(commit.files).toEqual([{ code: 'R', old: 'vecchio.txt', path: 'nuovo.txt', added: 0, removed: 0 }]);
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

  it('un diff oltre 2.000.000 di caratteri è troncato', async () => {
    const repo = await makeRepo();
    const lines = Array.from({ length: 12_000 }, (_, i) => `riga numero ${i} con un po' di testo`);
    repo.write('grande.txt', lines.join('\n') + '\n');
    repo.git('add', 'grande.txt');
    repo.git('commit', '-q', '-m', 'grande');
    // 240 modifiche distanti tra loro: 240 hunk, in tutto ben oltre il limite
    repo.write('grande.txt', lines.map((l, i) => (i % 50 === 0 ? `${l} MODIFICATA ${'x'.repeat(10_000)}` : l)).join('\n') + '\n');
    const diff = await readDiff(repo.path, { staged: false }, { path: 'grande.txt' });
    expect(diff.truncated).toBe(true);
    expect(diff.hunks.length).toBeGreaterThan(0);
    expect(diff.hunks.length).toBeLessThan(240);
    expect(diff.digest).toMatch(/^[0-9a-f]{64}$/);
    const size = diff.header.length + diff.hunks.reduce((n, h) => n + h.header.length + h.lines.reduce((m, l) => m + l.length + 1, 1), 0);
    expect(size).toBeLessThanOrEqual(2_000_000);
    // ogni hunk ha tante righe quante dichiara, tranne l'ultimo, che può essere tagliato
    for (const h of diff.hunks.slice(0, -1)) {
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(h.header)!;
      const old = Number(m[1] ?? 1); const now = Number(m[2] ?? 1);
      expect(h.lines.filter((l) => l[0] === ' ' || l[0] === '-').length).toBe(old);
      expect(h.lines.filter((l) => l[0] === ' ' || l[0] === '+').length).toBe(now);
    }
  });

  it('una sola riga oltre il limite si taglia senza spezzare un carattere fatto di due unità', async () => {
    for (const [name, lead] of [['pari.txt', ''], ['dispari.txt', 'x']] as const) {
      const repo = await makeRepo();
      repo.write(name, `${lead}${'😀'.repeat(1_100_000)}\n`);
      const { truncated, hunks } = await readDiff(repo.path, { staged: false }, { path: name });
      const line = hunks[0]!.lines[0]!;
      expect([truncated, !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(line), line.endsWith('😀'), line.length > 1_999_990], name).toEqual([true, true, true, true]);
    }
  });

  it('l\'impronta di ciò che è in stage cambia con contenuto, modo e nomi; non con i file fuori dallo stage', async () => {
    const repo = await makeRepo();
    repo.commit('base', { 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const mark = async () => (await readStatus(await info(repo))).staged;
    expect(await mark()).toBeUndefined();
    repo.write('a.txt', 'uno\n');
    expect(await mark()).toBeUndefined();
    repo.git('add', 'a.txt');
    const one = await mark();
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    repo.write('a.txt', 'due\n');
    repo.write('nuovo.txt', 'n\n');
    expect(await mark()).toBe(one);
    repo.git('add', 'a.txt');
    const two = await mark();
    expect(two).not.toBe(one);
    repo.git('mv', 'b.txt', 'c.txt');
    expect(await mark()).not.toBe(two);
  });

  it('il segno di un file cambia con il suo contenuto e con ciò che ne è in stage, e resta uguale se non cambia nulla', async () => {
    const repo = await makeRepo();
    repo.commit('base', { 'a.txt': 'a\n', 'via.txt': 'v\n' });
    const marks = async () => Object.fromEntries((await readStatus(await info(repo))).files.map((f) => [f.path, f.mark!]));
    repo.write('a.txt', 'uno\n');
    repo.write('nuovo.txt', 'n\n');
    rmSync(join(repo.path, 'via.txt'));
    const first = await marks();
    expect(new Set(Object.values(first)).size).toBe(3);
    expect(await marks()).toEqual(first);
    repo.write('a.txt', 'due\n'); // stessa lunghezza
    const second = await marks();
    expect([second['a.txt'] === first['a.txt'], second['nuovo.txt'] === first['nuovo.txt']]).toEqual([false, true]);
    repo.git('add', 'a.txt');
    const third = await marks();
    expect(third['a.txt']!.split(' ')[0]).toBe(second['a.txt']!.split(' ')[0]);
    expect(third['a.txt']).not.toBe(second['a.txt']);
  });

  it('l\'impronta delle differenze cambia anche per un file binario, uno troppo grande e uno con le righe troncate', async () => {
    const repo = await makeRepo();
    const big = (end: string) => `${'riga di testo abbastanza lunga\n'.repeat(200_000)}${end}\n`;
    const wide = (end: string) => `${'x'.repeat(50_000)}${end}\n`;
    const kinds: [string, (end: string) => string][] = [['binario.bin', (end) => `\0\u0001${end}`], ['grande.txt', big], ['largo.txt', wide]];
    repo.commit('base', Object.fromEntries(kinds.map(([file, text]) => [file, text('0')])));
    for (const tracked of [true, false]) {
      for (const [file, text] of kinds) {
        const name = tracked ? file : `nuovo-${file}`;
        repo.write(name, text('1'));
        const first = (await readDiff(repo.path, { staged: false }, { path: name })).digest;
        expect((await readDiff(repo.path, { staged: false }, { path: name })).digest, name).toBe(first);
        repo.write(name, text('2')); // stessa lunghezza
        expect((await readDiff(repo.path, { staged: false }, { path: name })).digest, name).not.toBe(first);
      }
    }
  });

  it('di un merge in sospeso dà il messaggio che git ha preparato, senza i commenti', async () => {
    const repo = await makeRepo();
    repo.git('switch', '-q', '-c', 'altro');
    repo.commit('altro', { 'a.txt': 'altro\n' });
    repo.git('switch', '-q', 'main');
    repo.commit('mio', { 'a.txt': 'mio\n' });
    expect((await readStatus(await info(repo))).message).toBeUndefined();
    try { repo.git('merge', 'altro'); } catch { /* il conflitto è voluto */ }
    expect(await readStatus(await info(repo))).toMatchObject({ pending: 'merge', message: 'Merge branch \'altro\'' });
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

const LONG = 'contenuto abbastanza lungo\nsu più righe\nper il rilevamento\ndi una rinomina\n';

describe('letture fedeli ai byte e alla struttura di git', () => {
  it('un testo non UTF-8 non si altera, ha digest distinti e non è a blocchi', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.path, 'l.txt'), Buffer.from('uno\n', 'latin1'));
    repo.git('add', 'l.txt'); repo.git('commit', '-q', '-m', 'l');
    writeFileSync(join(repo.path, 'l.txt'), Buffer.concat([Buffer.from('perch'), Buffer.from([0xe9]), Buffer.from('\n')]));
    const a = await readDiff(repo.path, { staged: false }, { path: 'l.txt' });
    writeFileSync(join(repo.path, 'l.txt'), Buffer.concat([Buffer.from('perch'), Buffer.from([0xe8]), Buffer.from('\n')]));
    const b = await readDiff(repo.path, { staged: false }, { path: 'l.txt' });
    expect(a.hunkable).toBe(false);
    expect(a.digest).not.toBe(b.digest);
    expect(a.hunks).toHaveLength(1);
  });

  it('un testo UTF-8 con BOM resta identico ed è a blocchi', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.path, 'b.txt'), '\uFEFFuno\n');
    repo.git('add', 'b.txt'); repo.git('commit', '-q', '-m', 'b');
    writeFileSync(join(repo.path, 'b.txt'), '\uFEFFdue\n');
    const d = await readDiff(repo.path, { staged: false }, { path: 'b.txt' });
    expect(d.hunkable).toBe(true);
    expect(d.hunks[0]!.lines).toEqual(['-\uFEFFuno', '+\uFEFFdue']);
  });

  it('un file diventato collegamento simbolico mostra entrambe le sezioni senza blocchi', async () => {
    if (process.platform === 'win32') return;
    const repo = await makeRepo();
    repo.commit('c', { cfg: 'ciao\n', altro: 'x\n' });
    rmSync(join(repo.path, 'cfg'));
    symlinkSync('altro', join(repo.path, 'cfg'));
    const status = await readStatus(await info(repo));
    expect(status.files).toContainEqual({ path: 'cfg', index: '.', worktree: 'T', mark: expect.any(String) });
    const d = await readDiff(repo.path, { staged: false }, { path: 'cfg' });
    expect(d.hunkable).toBe(false);
    expect(d.hunks.flatMap((h) => h.lines)).toEqual(['-ciao', '+altro', '\\ No newline at end of file']);
    expect(d.hunks.flatMap((h) => h.lines).some((l) => l.startsWith('diff'))).toBe(false);
  });

  it('un file sostituito da una cartella con lo stesso nome mostra solo il file', async () => {
    const repo = await makeRepo();
    repo.commit('c', { cfg: 'ciao\n' });
    rmSync(join(repo.path, 'cfg'));
    const sha = repo.commit('cartella', { 'cfg/x': 'z\n' });
    const commit = await readCommit(repo.path, sha);
    expect(commit.files).toEqual(expect.arrayContaining([{ code: 'D', path: 'cfg', added: 0, removed: 1 }, { code: 'A', path: 'cfg/x', added: 1, removed: 0 }]));
    const d = await readDiff(repo.path, { sha }, { path: 'cfg' });
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0]!.lines).toEqual(['-ciao']);
    expect(d.hunkable).toBe(true);
  });

  it('i casi che status elenca e non sono file danno una vista vuota, non un errore', async () => {
    const repo = await makeRepo();
    repo.commit('c', { cfg: 'ciao\n' });
    // repository annidato non tracciato
    mkdirSync(join(repo.path, 'nested'));
    repo.git('-C', join(repo.path, 'nested'), 'init', '-q');
    writeFileSync(join(repo.path, 'nested', 'f.txt'), 'x');
    repo.git('-C', join(repo.path, 'nested'), 'add', '-A');
    repo.git('-C', join(repo.path, 'nested'), '-c', 'user.name=a', '-c', 'user.email=a@b.c', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'x');
    // file tracciato sostituito da una cartella non tracciata
    rmSync(join(repo.path, 'cfg'));
    mkdirSync(join(repo.path, 'cfg'));
    writeFileSync(join(repo.path, 'cfg', 'y'), 'y\n');
    const nested = await readDiff(repo.path, { staged: false }, { path: 'nested/' });
    expect(nested).toMatchObject({ hunks: [], binary: false, hunkable: false });
    const cfg = await readDiff(repo.path, { staged: false }, { path: 'cfg' });
    expect(cfg.hunks[0]!.lines).toEqual(['-ciao']);
  });

  it('un commit radice mostra i file anche con log.showRoot=false', async () => {
    const repo = await makeRepo({ empty: true });
    const sha = repo.commit('radice', { 'a.txt': 'a\n' });
    repo.git('config', 'log.showRoot', 'false');
    expect((await readCommit(repo.path, sha)).files).toEqual([{ code: 'A', path: 'a.txt', added: 1, removed: 0 }]);
    expect((await readDiff(repo.path, { sha }, { path: 'a.txt' })).hunks).toHaveLength(1);
  });

  it('un conflitto non è a blocchi e un conflitto binario è riconosciuto', async () => {
    const repo = await makeRepo();
    repo.commit('base', { 'f.txt': 'base\n' });
    writeFileSync(join(repo.path, 'b.bin'), Buffer.from([0, 1]));
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'bin');
    repo.git('checkout', '--quiet', '-b', 'altro');
    repo.commit('altro', { 'f.txt': 'altro\n' });
    writeFileSync(join(repo.path, 'b.bin'), Buffer.from([0, 2]));
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'bin2');
    repo.git('checkout', '--quiet', 'main');
    repo.commit('principale', { 'f.txt': 'principale\n' });
    writeFileSync(join(repo.path, 'b.bin'), Buffer.from([0, 3]));
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'bin3');
    try { repo.git('merge', 'altro'); } catch { /* conflitto voluto */ }
    const text = await readDiff(repo.path, { staged: false }, { path: 'f.txt' });
    expect(text.hunkable).toBe(false);
    expect(text.hunks.length).toBeGreaterThan(0);
    const bin = await readDiff(repo.path, { staged: false }, { path: 'b.bin' });
    expect(bin).toMatchObject({ binary: true, hunks: [], hunkable: false });
  });

  it('Commit.refs tiene solo HEAD e riferimenti completi, anche in un clone superficiale', async () => {
    const repo = await makeRepo();
    repo.commit('due');
    const clone = join(repo.path, '..', 'clone');
    repo.git('clone', '--quiet', '--depth', '1', `file://${repo.path}`, clone);
    const log = await readLog(clone, { ref: null, skip: 0, limit: 10 });
    const refs = log.commits.flatMap((c) => c.refs);
    expect(refs).toContain('HEAD');
    expect(refs.every((r) => r === 'HEAD' || r.startsWith('refs/'))).toBe(true);
    repo.git('-C', clone, 'config', 'log.excludeDecoration', 'refs/heads/main');
    const hidden = await readLog(clone, { ref: null, skip: 0, limit: 10 });
    expect(hidden.commits[0]!.refs).toContain('refs/heads/main');
  });

  it('un file non tracciato molto grande non si legge per intero', async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.path, 'enorme.txt'), 'riga\n'.repeat(1_000_000)); // 5 MB
    const big = await readDiff(repo.path, { staged: false }, { path: 'enorme.txt' });
    expect(big).toMatchObject({ truncated: true, binary: false, hunkable: false });
    expect(big.hunks[0]!.lines.length).toBe(50_000);
    const other = Buffer.alloc(5_000_000, 1);
    writeFileSync(join(repo.path, 'enorme.bin'), Buffer.concat([Buffer.from([0]), other]));
    const bin = await readDiff(repo.path, { staged: false }, { path: 'enorme.bin' });
    expect(bin).toMatchObject({ binary: true, hunks: [], hunkable: false });
    expect(big.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('un sottomodulo con diff.submodule=log mostra comunque Subproject commit', async () => {
    const lib = await makeRepo();
    const repo = await makeRepo();
    repo.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', lib.path, 'sub');
    repo.git('commit', '-q', '-m', 'sub');
    lib.commit('nuovo');
    repo.git('-C', join(repo.path, 'sub'), 'pull', '--quiet');
    repo.git('config', 'diff.submodule', 'log');
    const d = await readDiff(repo.path, { staged: false }, { path: 'sub' });
    expect(d.hunks.flatMap((h) => h.lines).join('\n')).toContain('Subproject commit');
  });

  const SETTINGS: [string, string][] = [
    ['status.renames', 'false'], ['diff.renames', 'false'], ['diff.renames', 'copies'], ['log.showRoot', 'false'],
    ['diff.submodule', 'log'], ['diff.suppressBlankEmpty', 'true'], ['diff.orderFile', '/inesistente/ordine'],
    ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['color.diff', 'always'],
    ['core.quotePath', 'false'], ['log.excludeDecoration', 'refs/heads/main'], ['i18n.logOutputEncoding', 'ISO-8859-1'],
    ['diff.context', '1'], ['diff.interHunkContext', '9'], ['log.decorate', 'no'], ['diff.relative', 'true'],
  ];

  it('stato, log, commit e diff non cambiano con la configurazione di git', async () => {
    const repo = await makeRepo({ empty: true });
    const root = repo.commit('è radice', { 'a.txt': 'uno\n\ndue\ntre\n', 'è.txt': LONG });
    repo.commit('secondo', { 'a.txt': 'uno\n\nDUE\ntre\n' });
    repo.git('tag', 'v1');
    repo.git('mv', 'è.txt', 'rinominato.txt');
    repo.write('rinominato.txt', `${LONG}aggiunta\n`);
    repo.git('add', '-A');
    repo.write('a.txt', 'uno\n\nDUE\nquattro\n');
    repo.write('nuovo.txt', 'x\n');
    const snapshot = async () => {
      const status = await readStatus(await info(repo));
      return JSON.stringify({
        status: { ...status, lastFetch: null },
        refs: (await readRefs(repo.path)).map((r) => r.ref),
        log: await readLog(repo.path, { ref: null, skip: 0, limit: 10 }),
        root: await readCommit(repo.path, root),
        rootDiff: await readDiff(repo.path, { sha: root }, { path: 'è.txt' }),
        sha: await readDiff(repo.path, { sha: 'HEAD' }, { path: 'a.txt' }),
        staged: await readDiff(repo.path, { staged: true }, { path: 'rinominato.txt', old: 'è.txt' }),
        unstaged: await readDiff(repo.path, { staged: false }, { path: 'a.txt' }),
        untracked: await readDiff(repo.path, { staged: false }, { path: 'nuovo.txt' }),
      });
    };
    const expected = await snapshot();
    expect(JSON.parse(expected).status.files).toContainEqual({ path: 'rinominato.txt', old: 'è.txt', index: 'R', worktree: '.', mark: expect.any(String) });
    for (const [key, value] of SETTINGS) {
      repo.git('config', key, value);
      expect(await snapshot(), `${key}=${value}`).toBe(expected);
      repo.git('config', '--unset', key);
    }
  }, 20_000); // molti comandi uno dopo l'altro: 3 secondi da solo, di più con tutta la suite
});
