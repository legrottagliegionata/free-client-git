import { colorOf, initialsOf } from './workspace-mark';

describe('quadratino del workspace', () => {
  it('la sigla viene dalle prime due parole o dall\'inizio dell\'unica', () => {
    expect(['Piattaforma', 'Servizi esterni', 's3', 'x', 'élan-vital due', '  ', '🚀 lancio'].map(initialsOf)).toEqual(['PI', 'SE', 'S3', 'X', 'ÉV', '', 'LA']);
  });

  it('il colore dipende solo dall\'identificativo ed è uno degli otto', () => {
    const ids = Array.from({ length: 200 }, (_, n) => `workspace-${n}`);
    expect(ids.map(colorOf)).toEqual(ids.map(colorOf));
    expect([...new Set(ids.map(colorOf))].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});
