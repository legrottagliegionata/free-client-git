import { TerminalText } from './terminal';

describe('output di git come si legge in un terminale', () => {
  const show = (...chunks: string[]) => { const t = new TerminalText(); for (const c of chunks) t.add(c); return t.read(); };

  it('una riga riscritta con \\r si vede una volta sola, anche se arriva a pezzi', () => {
    expect(show('Scrittura 10%\rScrittura 5', '0%\r', 'Scrittura 100%, fatto\nfine')).toBe('Scrittura 100%, fatto\nfine');
    expect(show('uno\r', '\ndue\r\ntre')).toBe('uno\ndue\ntre');
  });

  it('i colori e gli altri comandi del terminale non si vedono, anche se spezzati', () => {
    expect(show('\x1b[31mErr', 'ore\x1b[', '0m \x1b]0;titolo\x07fine')).toBe('Errore fine');
  });

  it('di un output senza fine si tiene la fine', () => {
    const text = show(...Array.from({ length: 5_000 }, (_, n) => `riga ${n}\n`));
    expect([text.endsWith('riga 4999\n'), text.startsWith('… righe precedenti omesse\n'), text.split('\n').length]).toEqual([true, true, 2_002]);
    expect(show('x'.repeat(500_000)).length).toBeLessThan(120_000);
  });
});
