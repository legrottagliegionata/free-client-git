import type { BranchInfo, Replaced, RepoStatus } from '../../../../shared/api';
import { branch, status } from '../testing/fake-api';
import { pullState, pushState, whyNotSent } from './push-state';

const HEAD = 'a'.repeat(40);
const line = (over: Partial<RepoStatus> = {}) => status('a', { head: HEAD, branch: 'feature/x', upstream: 'origin/feature/x', ...over });
const info = (over: Partial<BranchInfo> = {}) => branch('feature/x', { sha: HEAD, ...over });
const replaced = (over: Partial<Omit<Replaced, 'total'>> & { total?: Partial<Replaced['total']> } = {}): Replaced => ({ remoteSha: 'c'.repeat(40), commits: [], integrated: true, previous: true, sha: HEAD, added: [], destination: 'origin/feature/x', warning: null, you: 'anna@example.com', ...over, total: { added: 1, replaced: 1, lost: 0, unsent: 1, ...over.total } });
const LOST = { total: { lost: 1 } };
const brief = (...args: Parameters<typeof pushState>) => { const s = pushState(...args); return [s.kind, s.label, s.count, s.why === null]; };

describe('il pulsante Push segue lo stato del branch', () => {
  it('commit da inviare: "Push" con il numero e la destinazione', () => {
    expect(pushState(line({ ahead: 2 }), info({ ahead: 2 }), null)).toMatchObject({ kind: 'push', label: 'Push', count: 2, why: null, destination: 'origin/feature/x', shielded: false });
  });

  it('mai inviato: "Pubblica", verso un branch con lo stesso nome, quando si sa che sul remoto non c\'è', () => {
    const first = replaced({ remoteSha: null, warning: 'Mai inviato: il push crea origin/feature/x', total: { added: 3, replaced: 0 } });
    const never = info({ upstream: null, state: 'unpublished' });
    expect(pushState(line({ upstream: null }), never, first)).toMatchObject({ kind: 'publish', label: 'Pubblica', count: 3, why: null, destination: 'origin/feature/x', asks: false, warning: 'Mai inviato: il push crea origin/feature/x' });
    // Segue develop, ma git non invierebbe lì.
    expect(pushState(line({ upstream: 'origin/develop', ahead: 1 }), never, first)).toMatchObject({ kind: 'publish', count: 3, destination: 'origin/feature/x' });
    // Finché non si sa, o se ciò che si sa è di un altro commit, non si promette nulla.
    for (const unknown of [null, replaced({ ...first, sha: 'b'.repeat(40) })]) expect(pushState(line({ upstream: null }), never, unknown)).toMatchObject({ kind: 'publish', why: 'Controllo che cosa c’è sul remoto' });
    // Se non si riesce a saperlo si può premere lo stesso, e prima si chiede.
    expect(pushState(line({ upstream: null }), never, null, true)).toMatchObject({ kind: 'publish', why: null, asks: true });
  });

  it('non segue nulla, ma sul remoto quel nome c\'è già: "Push", e prima si chiede', () => {
    const warning = 'Non segue un branch remoto: il push va su origin/feature/x, che esiste già';
    expect(pushState(line({ upstream: null }), info({ upstream: null, state: 'unpublished' }), replaced({ warning, total: { added: 2, replaced: 4 } })))
      .toMatchObject({ kind: 'push', label: 'Push', count: 2, why: null, asks: true, warning });
  });

  it('un branch remoto con un altro nome: prima si chiede, anche se non si è ancora letto che cosa cambia', () => {
    const renamed = [line({ ahead: 1, upstream: 'origin/feature/vecchio' }), info({ ahead: 1, upstream: 'refs/remotes/origin/feature/vecchio' })] as const;
    expect(pushState(...renamed, null)).toMatchObject({ kind: 'push', count: 1, why: null, asks: true, destination: 'origin/feature/vecchio', warning: undefined });
    expect(pushState(line({ ahead: 1 }), info({ ahead: 1 }), null)).toMatchObject({ asks: false, warning: null });
  });

  it('eliminato dal remoto: si può pubblicare di nuovo, e si sa che lo ricrea', () => {
    expect(pushState(line(), info({ gone: true, state: 'check' }), replaced({ remoteSha: null }))).toMatchObject({ kind: 'publish', label: 'Pubblica', recreates: true, asks: true });
  });

  it('niente da inviare, o solo da ricevere: spento, con il perché', () => {
    expect(brief(line(), info(), null)).toEqual(['push', 'Push', 0, false]);
    expect(pushState(line({ behind: 2 }), info(), null).why).toContain('2 commit in più');
  });

  it('il remoto ha la versione precedente dei propri commit: "Push forzato…"', () => {
    expect(brief(line({ ahead: 1, behind: 1 }), info(), replaced())).toEqual(['force', 'Push forzato…', 0, true]);
  });

  it('il remoto ha lavoro di altri che qui non c\'è, anche se ci era passato: "Push" spiega, e non parte', () => {
    // Anche i propri, se non sono mai stati nel branch: prima si guardano.
    expect(pushState(line({ ahead: 1, behind: 1 }), info(), replaced({ integrated: false }))).toMatchObject({ kind: 'diverged', label: 'Push', count: 1, why: null });
    expect(pushState(line({ ahead: 1, behind: 1 }), info(), replaced({ integrated: true, ...LOST }))).toMatchObject({ kind: 'diverged', label: 'Push', count: 1, why: null });
  });

  it('il remoto ha già tutto, con altri commit: si può allineare senza perdere nulla; se li ha riscritti l\'utente si sostituiscono', () => {
    const at = line({ ahead: 1, behind: 1 });
    for (const lost of [0, 1]) expect(pushState(at, info(), replaced({ integrated: false, total: { lost, unsent: 0 } }))).toMatchObject({ kind: 'rewritten', label: 'Push', count: 0, why: null });
    expect(brief(at, info(), replaced({ total: { unsent: 0 } }))).toEqual(['force', 'Push forzato…', 0, true]);
    // Di qui si perderebbe qualcosa: mai "nulla da inviare".
    expect(pushState(at, info(), replaced({ integrated: false })).kind).toBe('diverged');
  });

  it('perché il push non è partito: che cosa ha il remoto, e che cosa c\'è solo qui, per nome', () => {
    const c = (subject: string, over = {}) => ({ sha: subject, parents: [], author: 'Anna', date: 0, refs: [], subject, ...over });
    const marco = { name: 'Marco Riva', email: 'marco@example.com' };
    const say = (over: Parameters<typeof replaced>[0]) => whyNotSent(replaced({ integrated: false, ...over }));
    expect(say({ commits: [c('suo', { lost: { ...marco, why: 'author' } })], added: [c('mio lavoro di ieri', { unsent: true })], total: { replaced: 1, lost: 1, unsent: 1 } })).toEqual({
      text: 'origin/feature/x ha un commit con lavoro di Marco Riva che il tuo branch non ha. Sul remoto adesso non c’è «mio lavoro di ieri», che è solo qui. Il push non è partito: prima porta qui i commit del remoto, oppure sostituiscili apposta.',
    });
    const many = say({
      commits: [c('a', { lost: { ...marco, why: 'committer' } }), c('b', { lost: { name: 'Anna', email: 'anna@example.com', why: 'unseen' } }), c('c', { lost: { name: 'Anna', email: 'anna@example.com', why: 'unseen' } })],
      added: ['1', '2', '3', '4', '5'].map((n) => c(n, { unsent: true })), total: { replaced: 3, lost: 3, unsent: 5 },
    }).text;
    expect(many).toContain('ha un commit con lavoro di Marco Riva e 2 tuoi commit mai passati da questo branch, che il tuo branch non ha');
    expect(many).toContain('non ci sono «1», «2», «3» e altri 2, che sono solo qui');
    expect(say({ added: [c('mio', { unsent: true })], total: { replaced: 2, lost: 0, unsent: 1 } }).text).toContain('ha già alcuni cambiamenti di qui, con altri commit');
    expect(say({ total: { lost: 0, unsent: 0 } })).toEqual({ text: expect.stringMatching(/ha già tutto ciò che c’è qui, con altri commit.*senza perdere nulla/), command: 'git reset --keep origin/feature/x' });
  });

  it('finché non si sa di chi sono i commit sul remoto, o si sa di un branch che non è più quello, non si può premere', () => {
    expect(brief(line({ ahead: 1, behind: 1 }), info(), null)).toEqual(['push', 'Push', 1, false]);
    expect(brief(line({ ahead: 1, behind: 1 }), info(), replaced({ sha: 'b'.repeat(40) }))).toEqual(['push', 'Push', 1, false]);
    expect(brief(line({ ahead: 1 }), undefined, null)).toEqual(['push', 'Push', 1, false]);
  });

  it('su un branch protetto il push forzato non è disponibile, con spiegazione', () => {
    for (const name of ['develop', 'main', 'rilasci']) {
      const s = pushState(line({ branch: name, upstream: `origin/${name}`, ahead: 1, behind: 1, integration: 'refs/remotes/origin/rilasci' }), branch(name, { sha: HEAD }), replaced());
      expect([name, s.kind, s.label, s.why]).toEqual([name, 'force', 'Push forzato…', expect.stringContaining(name)]);
    }
  });

  it('un push diretto sul branch di integrazione, o verso uno protetto, va confermato', () => {
    expect(pushState(line({ branch: 'develop', upstream: 'origin/develop', ahead: 1 }), branch('develop', { sha: HEAD }), null).shielded).toBe(true);
    expect(pushState(line({ upstream: 'origin/rilasci', ahead: 1, integration: 'refs/remotes/origin/rilasci' }), info({ upstream: 'refs/remotes/origin/rilasci' }), null).shielded).toBe(true);
  });

  it('HEAD staccato, nessun commit, nessun remoto, operazione in sospeso: il perché', () => {
    expect(pushState(line({ branch: null }), undefined, null).why).toContain('branch');
    expect(pushState(line({ head: null }), undefined, null).why).toContain('commit');
    expect(pushState(line({ hasRemote: false }), undefined, null).why).toContain('remoto');
    expect(pushState(line({ ahead: 1, pending: 'rebase' }), info(), null).why).toContain('rebase');
    // Durante un rebase HEAD è staccato: conta ciò che va concluso.
    expect(pushState(line({ branch: null, pending: 'rebase' }), undefined, null).why).toContain('rebase');
    expect(pullState(line({ branch: null, pending: 'rebase' }), undefined).why).toContain('rebase');
  });
});

describe('il pulsante Pull', () => {
  it('serve un branch remoto seguito che esista, e nessuna operazione in sospeso', () => {
    expect(pullState(line({ behind: 3 }), info())).toEqual({ count: 3, why: null, renamed: false });
    expect(pullState(line(), info())).toMatchObject({ count: 0, why: null });
    for (const [status, branch] of [[line({ upstream: null }), info()], [line(), info({ gone: true })], [line({ pending: 'merge' }), info()], [line({ branch: null }), undefined], [line({ hasRemote: false }), info()]] as const) {
      expect(pullState(status, branch).why).toBeTruthy();
    }
  });
});
