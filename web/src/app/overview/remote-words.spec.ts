import type { GroupResult } from '../../../../shared/api';
import { remoteWords } from './remote-words';

const result = (over: Partial<GroupResult>): GroupResult => ({ target: { repo: 'a', ref: null, sha: null }, ok: false, code: 'rejected', message: '', ...over });

describe('remoteWords', () => {
  it('tiene le righe del remoto, senza avanzamento, colori e righe vuote', () => {
    const output = 'remote: Counting objects: 5, done.\nremote: \nremote: \x1b[31merror: GH006\x1b[0m: ramo protetto        \nremote:   Serve una revisione\nremote: Total 3 (delta 0)\n ! [remote rejected] x -> x (no)';
    expect(remoteWords(result({ output }))).toBe('error: GH006: ramo protetto\nServe una revisione');
    expect(remoteWords(result({ code: 'auth', output: 'remote: Token scaduto' }))).toBe('Token scaduto');
  });

  it('non inventa nulla se il remoto non ha scritto, e non gli attribuisce ciò che può venire da un hook locale', () => {
    expect(remoteWords(result({}))).toBe('');
    expect(remoteWords(result({ output: 'error: failed to push some refs' }))).toBe('');
    expect(remoteWords(result({ code: 'failed', output: 'remote: finto' }))).toBe('');
    expect(remoteWords(result({ ok: true, code: undefined, output: 'remote: Apri una pull request' }))).toBe('');
  });

  it('di una spiegazione lunghissima tiene l\'inizio: il resto è nell\'output', () => {
    expect(remoteWords(result({ output: Array.from({ length: 30 }, (_, n) => `remote: riga ${n}`).join('\n') })).split('\n').length).toBe(8);
  });
});
