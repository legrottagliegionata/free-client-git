import { fitLabels, labelsOf } from './labels';
import { personOf } from './people';
import { exactDate, shortDate } from './dates';

describe('etichette di un commit', () => {
  const shown = (refs: string[], branch: string | null) => labelsOf(refs, branch).map((l) => `${l.kind} ${l.text}${l.current ? ' *' : ''}${l.remotes.length ? ` + ${l.remotes}` : ''}`);

  it('un branch locale e il suo remoto fermi sullo stesso commit sono un\'etichetta sola', () => {
    expect(shown(['refs/heads/develop', 'refs/remotes/origin/develop', 'refs/remotes/copia/develop'], null)).toEqual(['branch develop + origin/develop,copia/develop']);
    expect(shown(['refs/remotes/origin/develop', 'refs/heads/altro'], null)).toEqual(['branch altro', 'remote develop']);
  });

  it('il branch attivo viene prima; poi locali, remoti e tag; HEAD del remoto non si mostra', () => {
    expect(shown(['refs/tags/v1', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/x', 'refs/heads/a', 'HEAD', 'refs/heads/b'], 'b'))
      .toEqual(['branch b *', 'branch a', 'remote x', 'tag v1']);
  });

  it('con HEAD staccato HEAD ha la sua etichetta', () => {
    expect(shown(['HEAD', 'refs/heads/a'], null)).toEqual(['head HEAD *', 'branch a']);
  });

  it('i nomi perdono il prefisso, come altrove; di un remoto diverso da origin resta il nome', () => {
    expect(shown(['refs/heads/feature/PIA-702-cache', 'refs/remotes/origin/hotfix/PIA-690', 'refs/remotes/copia/feature/x', 'refs/tags/rilasci/2.5'], null))
      .toEqual(['branch PIA-702-cache', 'remote PIA-690', 'remote copia/x', 'tag rilasci/2.5']);
    expect(labelsOf(['refs/remotes/origin/hotfix/PIA-690'], null)[0]!.about).toBe('Branch remoto origin/hotfix/PIA-690');
  });

  it('il nome intero e il remoto sono nella descrizione', () => {
    expect(labelsOf(['refs/heads/feature/x', 'refs/remotes/origin/feature/x'], 'feature/x')[0]!.about).toBe('Branch attivo feature/x\nAnche sul remoto: origin/feature/x');
  });

  it('se non entrano tutte, la prima c\'è sempre e si lascia posto al numero delle altre', () => {
    const labels = labelsOf(['refs/heads/uno', 'refs/heads/due', 'refs/heads/tre'], null);
    expect([fitLabels(labels, 500), fitLabels(labels, 160), fitLabels(labels, 10), fitLabels([], 10)]).toEqual([3, 2, 1, 0]);
  });
});

describe('persone e date', () => {
  it('iniziali, nome breve e un colore che dipende solo dal nome', () => {
    expect(personOf('Giulia Leone')).toMatchObject({ initials: 'GL', short: 'G. Leone' });
    expect(personOf('anna maria de rossi')).toMatchObject({ initials: 'AR', short: 'a. rossi' });
    expect(personOf('renovate[bot]')).toMatchObject({ initials: 'RE', short: 'renovate[bot]' });
    expect(personOf('').initials).toBe('?');
    expect(personOf('Èlia Òliva').initials).toBe('ÈÒ');
    expect(personOf('Giulia Leone').color).toBe(personOf('Giulia Leone').color);
  });

  it('la data è relativa finché aiuta, poi è il giorno, con l\'anno se non è questo', () => {
    const now = new Date(2026, 11, 17, 9, 30).getTime();
    const at = (...parts: [number, number, number, number, number]) => shortDate(new Date(...parts).getTime() / 1000, now);
    expect([at(2026, 11, 17, 9, 30), at(2026, 11, 17, 9, 18), at(2026, 11, 17, 8, 0), at(2026, 11, 17, 0, 10), at(2026, 11, 16, 23, 0), at(2026, 11, 15, 12, 0), at(2024, 11, 15, 12, 0)])
      .toEqual(['ora', '12 min', '1 h', '9 h', 'ieri', '15 dic', '15 dic 2024']);
    expect(shortDate(new Date(2026, 11, 16, 23, 0).getTime() / 1000, new Date(2026, 11, 17, 1, 0).getTime())).toBe('2 h');
    // Un orologio avanti non dà numeri negativi.
    expect(at(2026, 11, 19, 9, 0)).toBe('19 dic');
    // Come si uniscono giorno e ora dipende dalla versione di Node.
    expect(exactDate(new Date(2026, 11, 17, 9, 5).getTime() / 1000)).toMatch(/^giovedì 17 dicembre 2026.*09:05$/);
  });
});
