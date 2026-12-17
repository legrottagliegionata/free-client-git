import { branch, status } from '../testing/fake-api';
import { pullsAlone, pushOf, stateOf, stateOfRepo } from './branch-state';

const read = (over: Parameters<typeof branch>[1], remoteOnly = false) => {
  const { text, up, down } = stateOf(branch('x', over), remoteOnly);
  return [text, up, down].filter((part) => part !== undefined);
};

describe('stato dei branch', () => {
  it('etichette degli stati', () => {
    expect(read({ state: 'new' })).toEqual(['nuovo']);
    expect(read({ state: 'unpublished' })).toEqual(['mai inviato']);
    expect(read({ state: 'diverged', ahead: 3, behind: 1 })).toEqual(['divergente', 3, 1]);
    expect(read({ state: 'ahead', ahead: 2 })).toEqual(['2 da inviare']);
    expect(read({ state: 'behind', behind: 5 })).toEqual(['5 da ricevere']);
    expect(read({ state: 'done' })).toEqual(['concluso']);
    expect(read({ state: 'check' })).toEqual(['da controllare']);
    expect(read({ state: 'pushed' })).toEqual(['inviato']);
    expect(read({ state: 'pushed' }, true)).toEqual(['solo sul remoto']);
    // Senza branch di integrazione il server non sa dire se è concluso, ma inviato non lo è più.
    expect(read({ state: 'pushed', gone: true, missing: null })).toEqual(['eliminato dal remoto']);
  });

  it('il branch corrente di un repository usa i numeri dello stato, e dei ticket solo ciò che vale per lo stesso commit', () => {
    const sha = 'a'.repeat(40);
    expect(stateOfRepo(status('a'), undefined)?.text).toBe('allineato');
    expect(stateOfRepo(status('a', { upstream: null }), undefined)?.text).toBe('solo locale');
    expect(stateOfRepo(status('a', { ahead: 2 }), branch('x', { sha, state: 'done' }))?.text).toBe('2 da inviare');
    expect(stateOfRepo(status('a', { upstream: null }), branch('x', { sha, state: 'unpublished' }))?.text).toBe('mai inviato');
    expect(stateOfRepo(status('a', { upstream: null }), branch('x', { state: 'unpublished' }))?.text).toBe('solo locale');
    expect(stateOfRepo(status('a', { branch: null }), undefined)).toBeNull();
  });

  it('un push parte selezionato solo se il branch segue il suo omonimo e non è protetto', () => {
    const develop = 'refs/remotes/origin/develop';
    const ahead = (name: string, over = {}) => pushOf(branch(name, { state: 'ahead', ahead: 1, ...over }), 'refs/remotes/origin/rilascio');
    expect(ahead('feature/x')).toBe('ready');
    expect(ahead('feature/x', { upstream: 'refs/remotes/origin/feature/y' })).toBe('confirm');
    expect(['develop', 'master', 'main', 'rilascio'].map((name) => ahead(name))).toEqual(['confirm', 'confirm', 'confirm', 'confirm']);
    expect(pushOf(branch('x', { state: 'unpublished' }), develop)).toBe('confirm');
    expect(pushOf(branch('x', { state: 'check' }), develop)).toBe('confirm');
    expect(pushOf(branch('x', { state: 'diverged' }), develop)).toBe('blocked');
    expect((['new', 'behind', 'done', 'pushed'] as const).map((state) => pushOf(branch('x', { state }), develop))).toEqual([null, null, null, null]);
  });

  it('un pull parte selezionato solo se è un avanzamento diretto dal branch omonimo', () => {
    expect(pullsAlone(status('a', { behind: 2 }))).toBe(true);
    for (const over of [{ behind: 0 }, { behind: 2, ahead: 1 }, { behind: 2, pending: 'merge' as const }, { behind: 2, branch: 'feature/x' }, { behind: 2, upstream: null }, { behind: 2, error: 'no' }]) {
      expect(pullsAlone(status('a', over))).toBe(false);
    }
  });
});
