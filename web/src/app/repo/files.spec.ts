import { changedFiles, commitFiles, shortFolder, splitPath } from './files';

describe('file modificati', () => {
  it('lo stesso file può stare fuori e dentro lo stage; un conflitto sta a parte', () => {
    const { conflicts, unstaged, staged } = changedFiles([
      { path: 'a', index: 'M', worktree: 'M' }, { path: 'b', index: 'A', worktree: '.' }, { path: 'c', index: '.', worktree: 'D' }, { path: 'd', index: '?', worktree: '?' },
      { path: 'e', index: 'U', worktree: 'U' }, { path: 'f', index: 'A', worktree: 'A' }, { path: 'nuovo', old: 'vecchio', index: 'R', worktree: 'M' },
    ]);
    const short = (files: typeof staged) => files.map((f) => `${f.letter} ${f.path}${f.old ? ` < ${f.old}` : ''}`);
    expect(short(conflicts)).toEqual(['! e', '! f']);
    expect(short(unstaged)).toEqual(['M a', 'E c', 'N d', 'M nuovo']);
    expect(short(staged)).toEqual(['M a', 'N b', 'R nuovo < vecchio']);
    expect(new Set([...conflicts, ...unstaged, ...staged].map((f) => f.key)).size).toBe(9);
  });

  it('un codice sconosciuto non fa perdere il file', () => {
    expect(commitFiles('s', [{ code: 'X', path: 'a', added: null, removed: null }])[0]).toMatchObject({ letter: 'X', word: 'cambiato' });
  });

  it('nome e cartella, anche di un repository annidato', () => {
    expect([splitPath('src/a/B.java'), splitPath('README'), splitPath('moduli/interno/')]).toEqual([{ name: 'B.java', folder: 'src/a' }, { name: 'README', folder: '' }, { name: 'interno/', folder: 'moduli' }]);
    expect([shortFolder('src/a'), shortFolder('src'), shortFolder('')]).toEqual(['…/a', 'src', '']);
  });
});
