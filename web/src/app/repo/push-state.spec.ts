import type { BranchInfo, Replaced, RepoStatus } from '../../../../shared/api';
import { branch, status } from '../testing/fake-api';
import { pullState, pushState } from './push-state';

const HEAD = 'a'.repeat(40);
const line = (over: Partial<RepoStatus> = {}) => status('a', { head: HEAD, branch: 'feature/x', upstream: 'origin/feature/x', ...over });
const info = (over: Partial<BranchInfo> = {}) => branch('feature/x', { sha: HEAD, ...over });
const replaced = (over: Partial<Omit<Replaced, 'total'>> & { total?: Partial<Replaced['total']> } = {}): Replaced => ({ remoteSha: 'c'.repeat(40), commits: [], integrated: true, sha: HEAD, added: [], destination: 'origin/feature/x', you: 'anna@example.com', ...over, total: { added: 1, replaced: 1, others: 0, own: 1, unsent: 1, ...over.total } });
const LOST = { total: { others: 1, own: 0 } };
const brief = (...args: Parameters<typeof pushState>) => { const s = pushState(...args); return [s.kind, s.label, s.count, s.why === null]; };

describe('il pulsante Push segue lo stato del branch', () => {
  it('commit da inviare: "Push" con il numero e la destinazione', () => {
    expect(pushState(line({ ahead: 2 }), info({ ahead: 2 }), null)).toMatchObject({ kind: 'push', label: 'Push', count: 2, why: null, destination: 'origin/feature/x', shielded: false });
  });

  it('mai inviato: "Pubblica", verso un branch con lo stesso nome', () => {
    expect(pushState(line({ upstream: null }), info({ upstream: null, state: 'unpublished' }), null)).toMatchObject({ kind: 'publish', label: 'Pubblica', count: 0, why: null, destination: 'origin/feature/x' });
    // Segue develop, ma git non invierebbe lì.
    expect(pushState(line({ upstream: 'origin/develop', ahead: 3 }), info({ upstream: null, state: 'unpublished' }), null)).toMatchObject({ kind: 'publish', count: 0, destination: 'origin/feature/x' });
  });

  it('eliminato dal remoto: si può pubblicare di nuovo, e si sa che lo ricrea', () => {
    expect(pushState(line(), info({ gone: true, state: 'check' }), null)).toMatchObject({ kind: 'publish', label: 'Pubblica', recreates: true });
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

  it('senza nulla di nuovo da inviare il push forzato non si propone mai', () => {
    for (const integrated of [true, false]) expect(pushState(line({ ahead: 1, behind: 1 }), info(), replaced({ integrated, total: { unsent: 0 } }))).toMatchObject({ kind: 'rewritten', label: 'Push', count: 0, why: null });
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
    expect(pullState(line({ behind: 3 }), info())).toEqual({ count: 3, why: null });
    expect(pullState(line(), info())).toEqual({ count: 0, why: null });
    for (const [status, branch] of [[line({ upstream: null }), info()], [line(), info({ gone: true })], [line({ pending: 'merge' }), info()], [line({ branch: null }), undefined], [line({ hasRemote: false }), info()]] as const) {
      expect(pullState(status, branch).why).toBeTruthy();
    }
  });
});
