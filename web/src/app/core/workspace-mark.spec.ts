import { assignColors, initialsOf } from './workspace-mark';

describe('quadratino del workspace', () => {
  it('la sigla viene dalle prime due parole o dall\'inizio dell\'unica', () => {
    expect(['Piattaforma', 'Servizi esterni', 's3', 'x', 'élan-vital due', '  ', '🚀 lancio'].map(initialsOf)).toEqual(['PI', 'SE', 'S3', 'X', 'ÉV', '', 'LA']);
  });

  it('i colori sono diversi finché ce ne sono di liberi, poi si riusano i meno usati', () => {
    const ids = Array.from({ length: 10 }, (_, n) => `w${n}`);
    expect([...assignColors(new Map(), ids).values()]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 0, 1]);
  });

  it('un workspace tiene il suo colore quando gli altri si spostano, si aggiungono o si tolgono', () => {
    const before = assignColors(new Map(), ['a', 'b', 'c']);
    const after = assignColors(before, ['nuovo', 'c', 'a']);
    expect([after.get('a'), after.get('c')]).toEqual([before.get('a'), before.get('c')]);
    // Il colore di quello tolto è di nuovo libero.
    expect([...after.keys(), after.get('nuovo')]).toEqual(expect.arrayContaining(['nuovo', before.get('b')]));
    expect(after.size).toBe(3);
  });
});
