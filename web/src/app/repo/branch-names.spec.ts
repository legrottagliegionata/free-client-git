import { nameProblem } from './branch-names';

const refs = ['refs/heads/develop', 'refs/heads/feature/x', 'refs/remotes/origin/feature/y', 'refs/tags/v1'];

describe('nome di un branch nuovo', () => {
  it('accetta ciò che accetta git', () => {
    for (const name of ['feature/S3-9', 'à/è', 'v1', 'feature/x-2', 'feature/y', 'a.b', 'x@y', 'release/1.0']) expect([name, nameProblem(name, refs)]).toEqual([name, '']);
  });
  it('rifiuta ciò che git rifiuterebbe, e ciò che non può convivere con i branch che ci sono', () => {
    for (const name of ['a b', '-a', 'HEAD', '@', 'a..b', 'a@{b', '.a', 'a/.b', 'a.lock', 'a.lock/b', 'a/', '/a', 'a//b', 'a.', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a\tb']) expect([name, nameProblem(name, refs)]).toEqual([name, expect.stringMatching(/valido|spazi/)]);
    expect(nameProblem('Develop', refs)).toContain('Esiste già un branch "develop"');
    expect(nameProblem('feature', refs)).toContain('feature/x');
    expect(nameProblem('feature/x/y', refs)).toContain('feature/x');
    expect(nameProblem('Feature/z', refs)).toContain('maiuscole');
  });
});
