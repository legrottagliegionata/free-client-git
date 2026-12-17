import { TestBed } from '@angular/core/testing';
import type { ChangeKind } from '../../../../shared/api';
import { changes, FakeApi, repo, status, workspace } from '../testing/fake-api';
import { Api, ApiError } from './api';
import { Store } from './store';

const settle = async (ms = 1) => { await vi.advanceTimersByTimeAsync(ms); };

function boot(api: FakeApi): Store {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: Api, useValue: api }] });
  return TestBed.inject(Store);
}
async function started(api: FakeApi): Promise<Store> {
  const store = boot(api);
  await store.start();
  await settle();
  return store;
}

describe('Store', () => {
  let api: FakeApi;
  /** Fa passare il tempo con il server vivo: senza "alive" la connessione varrebbe come persa. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 20_000) { await settle(Math.min(left, 20_000)); api.emit({ type: 'alive' }); }
    await settle();
  };
  const visibility = async (state: 'visible' | 'hidden') => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(state === 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle(200);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b'), repo('c')]);
    api.add(workspace('w2'), [repo('x'), repo('y')]);
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('openRepo su un repository già aperto attiva la sua tab senza duplicarla', async () => {
    const store = await started(api);
    store.openRepo('a');
    store.openRepo('b');
    store.openRepo('a');
    expect(store.tabs()).toEqual(['a', 'b']);
    expect(store.activeTab()).toBe('a');
  });

  it('closeTab attiva la tab vicina; l\'ultima porta alla panoramica', async () => {
    const store = await started(api);
    for (const id of ['a', 'b', 'c']) store.openRepo(id);
    store.activate('b');
    store.closeTab('b');
    expect([store.tabs(), store.activeTab()]).toEqual([['a', 'c'], 'c']);
    store.closeTab('c');
    expect(store.activeTab()).toBe('a');
    store.closeTab('a');
    expect([store.tabs(), store.activeTab()]).toEqual([[], 'overview']);
  });

  it('chiudere una tab non attiva non cambia quella attiva', async () => {
    const store = await started(api);
    for (const id of ['a', 'b']) store.openRepo(id);
    store.closeTab('a');
    expect([store.tabs(), store.activeTab()]).toEqual([['b'], 'b']);
  });

  it('ogni workspace ritrova tab, tab attiva, filtri e branch del grafo dopo selectWorkspace e dopo un nuovo avvio', async () => {
    const store = await started(api);
    store.openRepo('a');
    store.openRepo('b');
    store.activate('a');
    store.setFilter('dirty');
    store.setQuery('core');
    store.setGraphRef('a', 'refs/heads/x');
    store.selectWorkspace('w2');
    await settle();
    expect([store.tabs(), store.activeTab(), store.filter(), store.query(), store.graphRef('a')]).toEqual([[], 'overview', null, '', null]);
    store.openRepo('y');
    store.selectWorkspace('w1');
    await settle();
    const expected = [['a', 'b'], 'a', 'dirty', 'core', 'refs/heads/x'];
    const read = (s: Store) => [s.tabs(), s.activeTab(), s.filter(), s.query(), s.graphRef('a')];
    expect(read(store)).toEqual(expected);
    await settle(1000);

    const again = await started(api);
    expect(again.active()?.id).toBe('w1');
    expect(read(again)).toEqual(expected);
    again.selectWorkspace('w2');
    await settle();
    expect(again.activeTab()).toBe('y');
  });

  it('salva una volta sola per più cambiamenti ravvicinati e conserva ciò che un\'altra finestra ha salvato', async () => {
    const store = await started(api);
    await settle(1000);
    const before = api.count('saveUi');
    store.openRepo('a');
    store.openRepo('b');
    api.saved = { futuro: 1, workspaces: { w2: { tabs: ['x'], active: 'x' } } };
    await settle(1000);
    expect(api.count('saveUi')).toBe(before + 1);
    expect(api.saved).toMatchObject({ futuro: 1, workspaces: { w1: { tabs: ['a', 'b'] }, w2: { tabs: ['x'] } } });
  });

  it('chiudere una finestra non cancella le tab appena salvate da un\'altra', async () => {
    const mine = await started(api);
    const other = TestBed.runInInjectionContext(() => new Store());
    await other.start();
    await settle(1000);
    other.selectWorkspace('w2');
    await settle();
    other.openRepo('x');
    await settle(1000);
    mine.openRepo('a');
    window.dispatchEvent(new Event('pagehide'));
    await settle(0);
    expect(api.saved).toMatchObject({ workspaces: { w1: { tabs: ['a'] }, w2: { tabs: ['x'] } } });
    // Dalla finestra che si chiude parte solo ciò che è cambiato lì.
    expect(api.uiChanges.at(-1)).toEqual({ workspaces: { w1: expect.objectContaining({ tabs: ['a'] }) } });
  });

  it('un salvataggio non riuscito si dice una volta sola, e di nuovo solo dopo uno riuscito', async () => {
    const store = await started(api);
    await settle(1000);
    api.errors.set('saveUi', new ApiError('Errore interno del server', 500));
    store.openRepo('a');
    await settle(1000);
    expect(store.notice()).toContain('non si riescono a salvare');
    store.notice.set(null);
    store.openRepo('b');
    await settle(1000);
    expect(store.notice()).toBeNull();
    api.errors.clear();
    store.openRepo('c');
    await settle(1000);
    expect(api.saved).toMatchObject({ workspaces: { w1: { tabs: ['a', 'b', 'c'] } } });
    api.errors.set('saveUi', new ApiError('Errore interno del server', 500));
    store.closeTab('c');
    await settle(1000);
    expect(store.notice()).not.toBeNull();
  });

  it('alla chiusura della finestra salva subito ciò che era in attesa', async () => {
    const store = await started(api);
    await settle(1000);
    store.openRepo('c');
    window.dispatchEvent(new Event('pagehide'));
    await settle(0);
    expect(api.saved).toMatchObject({ workspaces: { w1: { tabs: ['c'] } } });
  });

  it('uno stato salvato vecchio o danneggiato non impedisce l\'avvio', async () => {
    api.saved = { active: 5, sidebar: 'sì', workspaces: { w1: { tabs: ['a', 7, 'a', null], active: 'z', filter: 'boh', graph: [] }, w2: 'rotto' } };
    const store = await started(api);
    expect(store.active()?.id).toBe('w1');
    expect([store.tabs(), store.activeTab(), store.filter()]).toEqual([['a'], 'overview', null]);
  });

  it('una tab di un repository non più presente viene tolta senza errori', async () => {
    api.saved = { workspaces: { w1: { tabs: ['a', 'sparito', 'b'], active: 'sparito' } } };
    const store = await started(api);
    expect([store.tabs(), store.activeTab()]).toEqual([['a', 'b'], 'overview']);
  });

  it('un elenco di repository che non si riesce a leggere non fa perdere le tab salvate', async () => {
    api.saved = { workspaces: { w1: { tabs: ['a'], active: 'a' } } };
    const release = api.hold('repos:w1');
    const store = await started(api);
    expect(store.activeTab()).toBe('a');
    store.setQuery('x');
    await settle(1000);
    expect(api.saved).toMatchObject({ workspaces: { w1: { tabs: ['a'], active: 'a' } } });
    release();
    await settle();
    expect(store.tabs()).toEqual(['a']);
  });

  it('una risposta lenta del workspace precedente non cambia quello attivo', async () => {
    const releaseRepos = api.hold('repos:w1');
    const store = await started(api);
    store.selectWorkspace('w2');
    await settle();
    expect(store.repos().map((r) => r.id)).toEqual(['x', 'y']);
    expect(api.calls.find((c) => c.name === 'repos:w1')!.signal!.aborted).toBe(true);
    releaseRepos();
    await settle();
    expect(store.active()?.id).toBe('w2');
    expect(store.repos().map((r) => r.id)).toEqual(['x', 'y']);
    expect([...store.status().keys()].sort()).toEqual(['x', 'y']);
  });

  it('una riga di stato partita prima non sostituisce quella letta dopo', async () => {
    const store = await started(api);
    const release = api.hold('status:w1');
    void store.refresh();
    await settle();
    api.statusBy.set('w1', [status('a', { ahead: 2 })]);
    await store.refresh(['a']);
    expect(store.status().get('a')?.ahead).toBe(2);
    release();
    await settle();
    expect(store.status().get('a')?.ahead).toBe(2);
  });

  it('i totali contano i repository, non i commit', async () => {
    api.statusBy.set('w1', [status('a', { ahead: 3 }), status('b', { ahead: 3, files: changes(4) }), status('c')]);
    api.statusBy.set('w2', [status('x', { otherAhead: 2 }), status('y')]);
    const store = await started(api);
    expect(store.totals().get('w1')).toMatchObject({ push: 2, dirty: 1 });
    expect(store.totals().get('w2')).toMatchObject({ push: 1, dirty: 0 });
  });

  it('un repository e i suoi worktree contano uno', async () => {
    api.reposBy.set('w1', [repo('a'), repo('a-wt', { main: 'a' })]);
    api.statusBy.set('w1', [status('a', { otherAhead: 1, stash: 1 }), status('a-wt', { ahead: 1, otherAhead: 1, stash: 1 })]);
    const store = await started(api);
    expect(store.totals().get('w1')).toMatchObject({ push: 1, stash: 1 });
  });

  it('una riga invariata resta lo stesso oggetto, così non si ridisegna', async () => {
    const store = await started(api);
    const [map, a, b] = [store.status(), store.status().get('a'), store.status().get('b')];
    const list = store.repos();
    await store.refresh();
    expect(store.status()).toBe(map);
    expect(store.repos()).toBe(list);
    api.statusBy.set('w1', [status('a'), status('b', { ahead: 1 }), status('c')]);
    await store.refresh();
    expect(store.status().get('a')).toBe(a);
    expect(store.status().get('b')).not.toBe(b);
  });

  it('un evento "changed" rilegge solo quel repository', async () => {
    const store = await started(api);
    const whole = api.count('status:w1');
    api.statusBy.set('w1', [status('a'), status('b', { behind: 1 }), status('c')]);
    api.emit({ type: 'changed', repo: 'b' });
    await settle(300);
    expect(store.status().get('b')?.behind).toBe(1);
    expect(api.count('status:w1')).toBe(whole);
    expect(api.count('status:w1:b')).toBe(1);
  });

  it('un evento "workspaces" porta le modifiche di un\'altra finestra', async () => {
    const store = await started(api);
    api.list = [workspace('w1', { name: 'Nuovo nome' })];
    api.emit({ type: 'workspaces' });
    await settle(300);
    expect(store.workspaces().map((w) => w.name)).toEqual(['Nuovo nome']);
  });

  it('un repository comparso dopo una modifica della configurazione ha anche il suo stato', async () => {
    const store = await started(api);
    api.reposBy.get('w1')!.push(repo('nuovo'));
    api.statusBy.get('w1')!.push(status('nuovo', { ahead: 1 }));
    api.emit({ type: 'workspaces' });
    await settle(300);
    expect(store.status().get('nuovo')?.ahead).toBe(1);
  });

  it('se il workspace attivo viene tolto altrove si passa a un altro', async () => {
    const store = await started(api);
    api.list = [api.list[1]!];
    api.emit({ type: 'workspaces' });
    await settle(300);
    expect(store.active()?.id).toBe('w2');
    expect(store.repos().map((r) => r.id)).toEqual(['x', 'y']);
  });

  it('ogni 30 s rilegge la tab visibile: un repository solo, oppure tutti dalla panoramica', async () => {
    const store = await started(api);
    store.openRepo('b');
    const whole = api.count('status:w1');
    await settle(30_000);
    expect(api.count('status:w1:b')).toBe(1);
    expect(api.count('status:w1')).toBe(whole);
    api.emit({ type: 'alive' });
    store.activate('overview');
    await settle(30_000);
    expect(api.count('status:w1')).toBe(whole + 1);
  });

  it('con la tab di un repository aperta lo stato degli altri si rilegge ogni minuto', async () => {
    const store = await started(api);
    store.openRepo('b');
    // Un file modificato senza git add non dà avvisi.
    api.statusBy.set('w1', [status('a', { files: [{ path: 'x.txt', index: '.', worktree: 'M' }] }), status('b'), status('c')]);
    const whole = api.count('status:w1');
    await pass(62_000);
    expect(store.status().get('a')!.files.length).toBe(1);
    expect(api.count('status:w1')).toBe(whole + 1);
    await pass(5 * 60_000);
    expect(api.count('status:w1')).toBe(whole + 6);
    await visibility('hidden');
    const hidden = api.count('status:w1');
    await pass(3 * 60_000);
    expect(api.count('status:w1')).toBe(hidden);
  });

  it('un worktree tolto prima che se ne legga lo stato non resta come errore', async () => {
    const store = await started(api);
    await settle(5_000);
    for (const first of ['evento', 'elenco']) {
      api.reposBy.set('w1', [repo('a'), repo('wt', { main: 'a' }), repo('b'), repo('c')]);
      api.statusBy.set('w1', [status('a'), status('wt', { error: 'La cartella del repository non esiste più' }), status('b'), status('c')]);
      const release = api.hold(first === 'evento' ? 'status:w1:wt' : 'status:w1');
      if (first === 'evento') api.emit({ type: 'changed', repo: 'a', what: 'worktrees' }); else void store.refresh();
      await settle(2_500);
      expect(store.repos().map((r) => r.id)).toContain('wt');
      api.reposBy.set('w1', [repo('a'), repo('b'), repo('c')]);
      release();
      await settle(2_500);
      expect([first, store.repos().map((r) => r.id)]).toEqual([first, ['a', 'b', 'c']]);
    }
  });

  for (const tab of ['overview', 'b']) {
    it(`con la finestra sempre visibile un worktree nuovo compare e uno tolto sparisce (tab ${tab})`, async () => {
      api.reposBy.get('w1')!.push(repo('vecchio-wt', { main: 'a' }));
      api.statusBy.get('w1')!.push(status('vecchio-wt'));
      const store = await started(api);
      if (tab !== 'overview') store.openRepo(tab);
      await pass(60_000);
      api.reposBy.set('w1', [repo('a'), repo('nuovo-wt', { main: 'a' }), repo('b'), repo('c')]);
      api.statusBy.set('w1', [status('a'), status('nuovo-wt', { ahead: 1 }), status('b'), status('c')]);
      await pass(90_000);
      expect(store.repos().map((r) => r.id)).toEqual(['a', 'nuovo-wt', 'b', 'c']);
      expect(store.status().get('nuovo-wt')?.ahead).toBe(1);
      expect(store.status().has('vecchio-wt')).toBe(false);
    });
  }

  it('la scelta manuale di un repository non vale per un altro con lo stesso nome', async () => {
    api.reposBy.set('w1', [repo('a', { name: 'portal', path: '/uno/portal' })]);
    api.statusBy.set('w1', [status('a')]);
    api.list[0]!.integration = { '/due/portal': 'refs/remotes/origin/main' }; // escluso o scollegato
    const store = await started(api);
    expect(store.automaticIntegration('a')).toBe(store.status().get('a')!.integration);
  });

  it('un worktree tolto sparisce subito, appena la sua riga dà errore, e un errore che resta non fa rileggere di continuo', async () => {
    api.reposBy.get('w1')!.push(repo('wt', { main: 'a' }));
    api.statusBy.get('w1')!.push(status('wt'));
    const store = await started(api);
    const lists = api.count('repos:w1');
    api.statusBy.set('w1', [status('a'), status('b', { error: 'Impossibile leggere' }), status('c'), status('wt', { error: 'La cartella del repository non esiste più' })]);
    const release = api.hold('repos:w1');
    api.emit({ type: 'changed', repo: 'wt' });
    await settle(200);
    api.reposBy.set('w1', [repo('a'), repo('b'), repo('c')]);
    release();
    await settle(200);
    expect(store.repos().map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(api.count('repos:w1')).toBe(lists + 1);
    await store.refresh(['b']);
    await settle(200);
    await store.refresh(['b']);
    await settle(200);
    expect(api.count('repos:w1')).toBe(lists + 2);
  });

  it('un worktree tolto e rifatto nella stessa cartella mentre se ne legge lo stato non resta come errore', async () => {
    const wt = repo('wt', { main: 'a' });
    const gone = { error: 'Il repository non fa più parte del workspace' };
    const lines = (over: object) => [status('a'), status('b'), status('c'), status('wt', over)];
    api.reposBy.get('w1')!.push(wt);
    api.statusBy.set('w1', lines({}));
    const store = await started(api);
    await settle(5_000);
    // Rifatto prima che si rilegga l'elenco: lì c'è, uguale a prima, e nessun altro avviso arriverà.
    for (const change of [() => api.emit({ type: 'changed', repo: 'wt' }), () => void store.refresh()]) {
      api.statusBy.set('w1', lines(gone));
      const release = api.hold('repos:w1');
      change();
      await settle(200);
      // "Aggiorna" chiede prima l'elenco: lo si lascia passare, e si trattiene il successivo.
      release();
      api.statusBy.set('w1', lines({ branch: 'feature/rifatto' }));
      await settle(3_000);
      expect([store.status().get('wt')?.error, store.status().get('wt')?.branch]).toEqual([undefined, 'feature/rifatto']);
    }
    // Rifatto più tardi: lo dice il repository principale.
    api.statusBy.set('w1', lines(gone));
    api.emit({ type: 'changed', repo: 'wt' });
    await settle(3_000);
    api.statusBy.set('w1', lines({ branch: 'feature/di-nuovo' }));
    api.emit({ type: 'changed', repo: 'a', what: 'worktrees' });
    await settle(3_000);
    expect(store.status().get('wt')?.branch).toBe('feature/di-nuovo');
  });

  it('la tab di una cartella cancellata resta, e si sa quale era; se la cartella torna, torna anche lei', async () => {
    const store = await started(api);
    store.openRepos(['b', 'c']);
    const all = api.reposBy.get('w1')!;
    api.statusBy.set('w1', [status('a'), status('b', { error: 'La cartella del repository non esiste più', missing: true }), status('c')]);
    const release = api.hold('repos:w1');
    api.emit({ type: 'changed', repo: 'b' });
    await settle(200);
    // Ancora nell'elenco, ma già senza cartella.
    expect([store.repos().map((r) => r.id), store.missing('b')?.path]).toEqual([['a', 'b', 'c'], '/progetti/w1/b']);
    api.reposBy.set('w1', all.filter((r) => r.id !== 'b'));
    release();
    await settle(200);
    expect([store.repos().map((r) => r.id), store.tabs(), store.activeTab(), store.missing('b')?.name, store.missing('c')]).toEqual([['a', 'c'], ['b', 'c'], 'b', 'b', null]);
    api.reposBy.set('w1', all);
    api.statusBy.set('w1', [status('a'), status('b'), status('c')]);
    await store.refresh();
    expect([store.tabs(), store.missing('b')]).toEqual([['b', 'c'], null]);
  });

  it('se è la configurazione a togliere un repository la sua tab se ne va; una chiusa non torna', async () => {
    const store = await started(api);
    store.openRepos(['b', 'c']);
    const all = api.reposBy.get('w1')!;
    api.list[0]!.excluded = ['/progetti/w1/b'];
    api.reposBy.set('w1', all.filter((r) => r.id !== 'b'));
    api.emit({ type: 'workspaces' });
    await settle(300);
    expect([store.tabs(), store.missing('b')]).toEqual([['c'], null]);
    api.reposBy.set('w1', all.filter((r) => r.id === 'a'));
    await store.refresh();
    expect(store.tabs()).toEqual(['c']);
    store.closeTab('c');
    expect([store.tabs(), store.activeTab(), store.missing('c')]).toEqual([[], 'overview', null]);
  });

  it('al ritorno in primo piano rilegge anche l\'elenco, se è vecchio, anche quando lo stato è appena stato letto', async () => {
    const store = await started(api);
    await settle(1_000);
    const lists = api.count('repos:w1');
    window.dispatchEvent(new Event('focus'));
    await settle(200);
    expect(api.count('repos:w1')).toBe(lists);
    vi.setSystemTime(Date.now() + 61_000);
    await store.refresh(['a']);
    window.dispatchEvent(new Event('focus'));
    await settle(200);
    expect(api.count('repos:w1')).toBe(lists + 1);
  });

  it('una finestra nascosta lascia libera la connessione degli eventi; quando torna la riapre e si aggiorna', async () => {
    const store = await started(api);
    expect(api.streams()).toBe(1);
    await visibility('hidden');
    expect(api.streams()).toBe(0);
    await settle(120_000);
    expect(api.streams()).toBe(0);
    expect(store.offline()).toBe(false);
    api.list[0]!.name = 'Cambiato altrove';
    api.statusBy.set('w1', [status('a', { ahead: 4 }), status('b'), status('c')]);
    api.statusBy.set('w2', [status('x', { ahead: 1 }), status('y')]);
    await visibility('visible');
    expect(api.streams()).toBe(1);
    expect(store.offline()).toBe(false);
    expect(store.workspaces()[0]!.name).toBe('Cambiato altrove');
    expect(store.status().get('a')?.ahead).toBe(4);
    expect(store.totals().get('w2')?.push).toBe(1);
  });

  it('una finestra nascosta non riprova a collegarsi, e un server sparito nel frattempo si segnala al ritorno', async () => {
    const store = await started(api);
    await visibility('hidden');
    api.down = true;
    await settle(60_000);
    const tries = api.count('events');
    expect(store.offline()).toBe(false);
    await visibility('visible');
    expect(store.offline()).toBe(true);
    expect(api.count('events')).toBe(tries + 1);
  });

  it('quando il server torna spariscono gli avvisi dovuti alla sua assenza, non gli altri', async () => {
    const store = await started(api);
    const [a] = store.repos();
    api.down = true;
    api.drop();
    await store.toggleFavorite(a!);
    expect(store.notice()).toContain('Preferito non salvato');
    api.down = false;
    await settle(2_000);
    expect([store.offline(), store.notice()]).toEqual([false, null]);
    api.errors.set('saveWorkspaces', new ApiError('La configurazione non è un JSON valido', 500));
    await store.toggleFavorite(store.repos()[0]!);
    api.drop();
    await settle(2_000);
    expect([store.offline(), store.notice()]).toEqual([false, 'Preferito non salvato. La configurazione non è un JSON valido']);
  });

  it('al ritorno in primo piano rilegge lo stato', async () => {
    const store = await started(api);
    await settle(5_000);
    const whole = api.count('status:w1');
    api.statusBy.set('w1', [status('a', { files: changes(1) }), status('b'), status('c')]);
    window.dispatchEvent(new Event('focus'));
    await settle(200);
    expect(api.count('status:w1')).toBe(whole + 1);
    expect(store.status().get('a')?.files.length).toBe(1);
  });

  it('se il server sparisce lo dice, riprova con attese crescenti e al ritorno rilegge tutto', async () => {
    const store = await started(api);
    api.down = true;
    api.drop();
    await settle();
    expect(store.offline()).toBe(true);
    const tries = () => api.count('events');
    const first = tries();
    await settle(1_000);
    expect(tries()).toBe(first + 1);
    await settle(1_000);
    expect(tries()).toBe(first + 1);
    await settle(1_000);
    expect(tries()).toBe(first + 2);
    api.down = false;
    api.statusBy.set('w1', [status('a', { ahead: 9 }), status('b'), status('c')]);
    await settle(4_000);
    expect(store.offline()).toBe(false);
    await settle(300);
    expect(store.status().get('a')?.ahead).toBe(9);
  });

  it('un server che non torna entro 30 secondi non tornerà da solo: lo si dice, finché non torna davvero', async () => {
    const store = await started(api);
    api.down = true;
    api.drop();
    await settle(1_000);
    expect([store.offline(), store.unreachable()]).toEqual([true, false]);
    await settle(28_000);
    expect(store.unreachable()).toBe(false);
    await settle(2_000);
    expect(store.unreachable()).toBe(true);
    api.down = false;
    await settle(31_000);
    expect([store.offline(), store.unreachable()]).toEqual([false, false]);
    // Un'interruzione breve non lascia un conto alla rovescia.
    api.drop();
    await settle(5_000);
    expect(store.offline()).toBe(false);
    await pass(40_000);
    expect(store.unreachable()).toBe(false);
  });

  it('un flusso di eventi muto per troppo tempo vale come disconnesso', async () => {
    await started(api);
    const first = api.count('events');
    await settle(40_000);
    api.emit({ type: 'alive' });
    await settle(40_000);
    expect(api.count('events')).toBe(first);
    await settle(10_000);
    expect(api.count('events')).toBeGreaterThan(first);
  });

  it('la finestra dà un segno di vita al minuto, anche nascosta, e saluta quando si chiude', async () => {
    const store = await started(api);
    expect(api.present.size).toBe(1);
    await visibility('hidden');
    const before = api.count('presence');
    await pass(180_000);
    expect(api.count('presence')).toBe(before + 3);
    window.dispatchEvent(new Event('pagehide'));
    await settle();
    expect(api.present.size).toBe(0);
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await settle();
    expect(api.present.size).toBe(1);
    api.errors.set('presence', new ApiError('GitWorkspaces non risponde', 0));
    await settle(60_000);
    expect(store.notice()).toBeNull();
  });

  it('una finestra che non riesce a leggere la configurazione conta lo stesso come aperta, una volta sola', async () => {
    api.errors.set('workspaces', new ApiError('La configurazione non è un JSON valido', 500));
    const store = boot(api);
    await store.start();
    expect(store.failure()).not.toBeNull();
    api.errors.clear();
    await store.start();
    await settle();
    expect(api.present.size).toBe(1);
  });

  it('un errore all\'avvio si può riprovare senza perdere lo stato salvato', async () => {
    api.saved = { workspaces: { w1: { tabs: ['a'], active: 'a' } } };
    api.down = true;
    const store = await started(api);
    expect(store.failure()).toContain('non risponde');
    api.down = false;
    await store.start();
    await settle();
    expect(store.failure()).toBeNull();
    expect(store.activeTab()).toBe('a');
  });

  it('un preferito si aggiunge alla configurazione più recente senza toccarne il resto', async () => {
    const store = await started(api);
    api.list[0] = workspace('w1', { favorites: ['/altro'], done: { '/r': { 'refs/heads/x': 'f'.repeat(40) } } });
    await store.toggleFavorite(store.repos()[1]!);
    expect(api.list[0]).toMatchObject({ favorites: ['/altro', '/progetti/w1/b'], done: { '/r': { 'refs/heads/x': 'f'.repeat(40) } } });
    expect(store.repos().find((r) => r.id === 'b')!.favorite).toBe(true);
    await store.toggleFavorite(store.repos().find((r) => r.id === 'b')!);
    expect(api.list[0]!.favorites).toEqual(['/altro']);
  });

  it('due modifiche della configurazione insieme non si sovrascrivono', async () => {
    const store = await started(api);
    const [a, b] = store.repos();
    await Promise.all([store.toggleFavorite(a!), store.toggleFavorite(b!)]);
    expect(api.list[0]!.favorites).toEqual(['/progetti/w1/a', '/progetti/w1/b']);
  });

  it('i ticket si leggono a richiesta e restano del loro workspace', async () => {
    const ticket = { code: 'S3-1', closed: false, groups: [] };
    api.ticketsBy.set('w1', [ticket]);
    const store = await started(api);
    expect(store.tickets()).toBeNull();
    const release = api.hold('tickets:w1');
    const reading = store.loadTickets();
    store.selectWorkspace('w2');
    release();
    await reading;
    expect(store.tickets()).toBeNull();
    store.selectWorkspace('w1');
    await store.loadTickets();
    expect(store.tickets()).toEqual([ticket]);
  });

  it('un worktree nuovo compare subito, quando cambia il suo repository principale', async () => {
    const store = await started(api);
    await settle(5_000);
    api.reposBy.set('w1', [repo('a'), repo('a-wt', { main: 'a' }), repo('b'), repo('c')]);
    api.statusBy.set('w1', [status('a'), status('a-wt', { branch: 'feature/x' }), status('b'), status('c')]);
    api.emit({ type: 'changed', repo: 'a' });
    await settle(200);
    expect(store.repos().map((r) => r.id)).toEqual(['a', 'a-wt', 'b', 'c']);
    expect(store.status().get('a-wt')?.branch).toBe('feature/x');
  });

  it('molti cambiamenti di fila non fanno rileggere l\'elenco ogni volta, e l\'ultimo non si perde', async () => {
    const store = await started(api);
    await settle(5_000);
    const lists = api.count('repos:w1');
    for (let n = 0; n < 10; n++) { api.emit({ type: 'changed', repo: 'a' }); await settle(200); }
    api.reposBy.get('w1')!.push(repo('nuovo'));
    api.emit({ type: 'changed', repo: 'a' });
    await settle(5_000);
    expect(api.count('repos:w1') - lists).toBeLessThanOrEqual(3);
    expect(store.repos().map((r) => r.id)).toContain('nuovo');
  });

  it('i ticket si rileggono solo se qualcuno li guarda e qualcosa è cambiato; finché non arrivano restano quelli di prima', async () => {
    const [one, two] = [{ code: 'S3-1', closed: false, groups: [] }, { code: 'S3-2', closed: false, groups: [] }];
    api.ticketsBy.set('w1', [one, two]);
    const store = await started(api);
    api.emit({ type: 'changed', repo: 'a' });
    await settle(5_000);
    expect(api.count('tickets:w1')).toBe(0);
    const stop = store.followTickets();
    await settle(10);
    expect(api.count('tickets:w1')).toBe(1);
    const [first, second] = store.tickets()!;
    await settle(40_000);
    expect(api.count('tickets:w1')).toBe(1);

    const release = api.hold('tickets:w1');
    api.ticketsBy.set('w1', [one, { ...two, closed: true }]);
    for (let n = 0; n < 5; n++) { api.emit({ type: 'changed', repo: 'a' }); await settle(200); }
    await settle(1_000);
    expect(store.tickets()).toEqual([first, second]);
    release();
    await settle(5_000);
    // Uno per i primi cambiamenti, uno per quelli arrivati durante la lettura.
    expect(api.count('tickets:w1')).toBeLessThanOrEqual(3);
    expect(store.tickets()![0]).toBe(first);
    expect(store.tickets()![1]!.closed).toBe(true);
    stop();
    const reads = api.count('tickets:w1');
    api.emit({ type: 'changed', repo: 'a' });
    await settle(5_000);
    expect(api.count('tickets:w1')).toBe(reads);
  });

  describe('dopo un evento si rilegge solo ciò che può essere cambiato', () => {
    const ONE = { code: 'S3-1', closed: false, groups: [] };
    let store: Store;
    let mark: number;
    beforeEach(async () => {
      api.ticketsBy.set('w1', [ONE]);
      store = await started(api);
      store.followTickets();
      await settle(5_000);
      mark = api.calls.length;
      api.ticketReads.length = 0;
    });
    const since = () => api.calls.slice(mark).map((c) => c.name);
    const say = (repo: string, what?: ChangeKind) => api.emit({ type: 'changed', repo, what });

    it('un commit in uno di molti worktree: una richiesta sola, con i file di uno e i riferimenti di tutti', async () => {
      const many = Array.from({ length: 14 }, (_, n) => `wt${n}`);
      api.add(workspace('w4'), [repo('m'), ...many.map((id) => repo(id, { main: 'm' }))]);
      store = await started(api);
      store.followTickets();
      store.selectWorkspace('w4');
      await settle(5_000);
      const before = [api.count('status:w4'), api.count('repos:w4')];
      api.statusReads.length = 0;
      api.ticketReads.length = 0;
      say('wt3', 'index');
      for (const id of ['m', ...many]) say(id, 'shared');
      await settle(5_000);
      expect(api.statusReads).toEqual([{ full: ['wt3'], shared: ['m', ...many.filter((id) => id !== 'wt3')] }]);
      expect(api.ticketReads.map((ids) => ids!.toSorted())).toEqual([['m', ...many].toSorted()]);
      expect([api.count('status:w4'), api.count('repos:w4')]).toEqual(before);
    });

    it('un tag: né stato né ticket né elenco', async () => {
      say('a', 'tags');
      await settle(5_000);
      expect(since()).toEqual([]);
    });

    it('l\'indice: solo lo stato di quel repository', async () => {
      say('a', 'index');
      await settle(5_000);
      expect(since()).toEqual(['status:w1:a']);
    });

    it('i riferimenti: lo stato e i ticket di quei repository, non l\'elenco', async () => {
      say('a', 'refs');
      say('b', 'refs');
      say('c', 'index');
      await settle(5_000);
      expect(since().sort()).toEqual(['status:w1:a', 'status:w1:b', 'status:w1:c', 'tickets:w1']);
      expect(api.ticketReads.map((ids) => ids?.toSorted())).toEqual([['a', 'b']]);
    });

    it('di più avvisi sullo stesso repository vale quello più ampio, in qualunque ordine', async () => {
      for (const order of [['index', 'refs'], ['refs', 'index']] as const) {
        for (const what of order) say('a', what);
        await settle(5_000);
        expect(api.ticketReads.splice(0)).toEqual([['a']]);
      }
      expect(since()).not.toContain('repos:w1');
      say('a', 'worktrees');
      say('a', 'index');
      await settle(5_000);
      expect(since()).toContain('repos:w1');
      expect(api.ticketReads).toEqual([['a']]);
    });

    it('un avviso che non dice che cosa vale per tutto', async () => {
      say('a');
      await settle(5_000);
      expect(since()).toEqual(expect.arrayContaining(['status:w1:a', 'repos:w1', 'tickets:w1']));
    });

    it('i cambiamenti arrivati durante una lettura dei ticket si leggono tutti con quella dopo', async () => {
      const release = api.hold('tickets:w1');
      say('a', 'refs');
      await settle(2_000);
      for (const repo of ['b', 'c']) { say(repo, 'refs'); await settle(500); }
      release();
      await settle(5_000);
      expect(api.ticketReads.map((ids) => ids?.toSorted())).toEqual([['a'], ['b', 'c']]);
    });

    it('"Aggiorna" rilegge tutto, e così il ritorno alla finestra dopo un minuto; dopo una lettura parziale anche il tempo, ma non più di una volta al minuto', async () => {
      await store.refresh();
      await settle(5_000);
      expect(api.ticketReads.splice(0)).toEqual([null]);
      // Tornando alla finestra solo se l'ultima lettura completa ha più di un minuto: chi va e viene non la rifà ogni volta.
      for (let n = 0; n < 5; n++) { await pass(8_000); window.dispatchEvent(new Event('focus')); }
      await settle(5_000);
      expect(api.ticketReads.splice(0)).toEqual([]);
      await pass(25_000);
      window.dispatchEvent(new Event('focus'));
      await settle(5_000);
      expect(api.ticketReads.splice(0)).toEqual([null]);
      // Senza cambiamenti non c'è nulla da verificare.
      await pass(180_000);
      expect(api.ticketReads).toEqual([]);
      for (let n = 0; n < 60; n++) { say('a', 'refs'); await pass(3_000); }
      const whole = api.ticketReads.filter((ids) => ids === null).length;
      expect(whole).toBeGreaterThanOrEqual(2);
      expect(whole).toBeLessThanOrEqual(3);
      api.ticketReads.length = 0;
      await pass(95_000);
      expect(api.ticketReads.filter((ids) => ids === null).length).toBe(1);
      api.ticketReads.length = 0;
      await pass(180_000);
      expect(api.ticketReads).toEqual([]);
    });

    it('dopo una lettura non riuscita la successiva è completa', async () => {
      api.errors.set('tickets:w1', new ApiError('guasto', 500));
      say('a', 'refs');
      await settle(5_000);
      api.errors.clear();
      say('b', 'refs');
      await settle(5_000);
      expect(api.ticketReads).toEqual([['a'], null]);
    });

    it('un segno "concluso" non fa rileggere gli altri repository: a sapere che cosa ne dipende è il server', async () => {
      await store.setDone(repo('a'), 'refs/heads/x', 'f'.repeat(40));
      await settle(5_000);
      expect(api.ticketReads).toEqual([[]]);
    });

    it('se si cambia workspace durante la lettura, al ritorno si riprende da ciò che mancava', async () => {
      const release = api.hold('tickets:w1');
      say('a', 'refs');
      await settle(2_000);
      store.selectWorkspace('w2');
      release();
      await settle(5_000);
      api.ticketReads.length = 0;
      store.selectWorkspace('w1');
      await settle(5_000);
      expect(api.ticketReads).toEqual([['a']]);
    });

    it('la testa di un branch cambiata senza un avviso fa comunque rileggere i ticket di quel repository', async () => {
      api.statusBy.set('w1', [status('a', { head: 'e'.repeat(40) }), status('b'), status('c')]);
      say('a', 'index');
      await settle(5_000);
      expect(api.ticketReads).toEqual([['a']]);
    });
  });

  describe('chi mostra un repository sa che cosa rileggere', () => {
    let store: Store;
    let before: number[];
    const counts = () => ['a', 'b'].flatMap((id) => [store.readingsOf(id), store.historyOf(id)]);
    /** Di quanto sono cresciuti: file di a, storia di a, file di b, storia di b. */
    const grown = () => { const now = counts(); const by = now.map((n, at) => n - before[at]!); before = now; return by; };
    const say = async (repos: string[], what?: ChangeKind) => { for (const repo of repos) api.emit({ type: 'changed', repo, what }); await settle(5_000); };
    beforeEach(async () => {
      api.add(workspace('w3'), 'abcdefgh'.split('').map((id) => repo(id)));
      store = await started(api);
      store.selectWorkspace('w3');
      await settle(1_000);
      before = counts();
    });

    it('l\'indice: i file, non la storia; i riferimenti o un avviso che non dice che cosa: tutto', async () => {
      await say(['a'], 'index');
      expect(grown()).toEqual([1, 0, 0, 0]);
      for (const what of ['refs', 'shared', 'worktrees', undefined] as const) {
        await say(['a'], what);
        expect(grown()).toEqual([1, 1, 0, 0]);
      }
    });

    it('un tag creato o tolto è solo storia', async () => {
      await say(['a'], 'tags');
      expect(grown()).toEqual([0, 1, 0, 0]);
      for (const what of ['index', 'tags'] as const) api.emit({ type: 'changed', repo: 'a', what });
      await settle(5_000);
      expect(grown()).toEqual([1, 1, 0, 0]);
    });

    it('i cambiamenti di altri repository non contano, nemmeno quando sono tanti', async () => {
      const whole = api.count('status:w3');
      await say(['b', 'c', 'd', 'e', 'f', 'g', 'h'], 'refs');
      expect(api.count('status:w3')).toBe(whole);
      expect(grown()).toEqual([0, 0, 1, 1]);
      await say(['a', 'c', 'd', 'e', 'f', 'g', 'h'], 'index');
      expect(grown()).toEqual([1, 0, 0, 0]);
    });

    it('una testa o un branch di integrazione diversi contano come storia anche senza un avviso che lo dica', async () => {
      api.statusBy.set('w3', [status('a', { head: 'e'.repeat(40) }), status('b')]);
      await say(['a'], 'index');
      expect(grown()).toEqual([1, 1, 0, 0]);
      api.statusBy.set('w3', [status('a', { head: 'e'.repeat(40), integration: 'refs/remotes/origin/main' }), status('b')]);
      await say(['a'], 'index');
      expect(grown()).toEqual([1, 1, 0, 0]);
    });

    it('"Aggiorna", il ritorno alla finestra e il controllo periodico della tab aperta valgono per tutto: un avviso può perdersi', async () => {
      await store.refresh();
      expect(grown()).toEqual([1, 1, 1, 1]);
      window.dispatchEvent(new Event('focus'));
      await settle(1_000);
      expect(grown()).toEqual([1, 1, 1, 1]);
      store.openRepo('a');
      await pass(31_000);
      expect(grown()).toEqual([1, 1, 0, 0]);
    });

    it('un avviso più ristretto, arrivato mentre si legge, non nasconde quello più ampio', async () => {
      const release = api.hold('status:w3:a');
      await say(['a'], 'refs');
      await say(['a'], 'index');
      release();
      await settle(1_000);
      expect(grown()[1]).toBe(1);
    });

    it('una lettura interrotta non fa perdere che cosa era cambiato', async () => {
      const release = api.hold('status:w3');
      await say('abcdefgh'.split(''), 'refs');
      void store.refresh();
      release();
      await settle(1_000);
      expect(grown().every((n) => n > 0)).toBe(true);
    });
  });

  describe('con la panoramica visibile i ticket si rileggono tutti ogni 5 minuti, perché un avviso può perdersi', () => {
    let store: Store;
    let leave: () => void;
    beforeEach(async () => {
      store = await started(api);
      leave = store.followTickets();
      await settle(5_000);
      api.ticketReads.length = 0;
    });

    it('anche se nulla è cambiato, e contando dall\'ultima lettura completa', async () => {
      await pass(4 * 60_000);
      expect(api.ticketReads).toEqual([]);
      await pass(90_000);
      expect(api.ticketReads).toEqual([null]);
      await pass(10 * 60_000);
      expect(api.ticketReads).toEqual([null, null, null]);
      await store.refresh();
      await settle(5_000);
      api.ticketReads.length = 0;
      await pass(4 * 60_000);
      expect(api.ticketReads).toEqual([]);
    });

    it('non se la panoramica o la finestra non si vedono', async () => {
      await visibility('hidden');
      await pass(11 * 60_000);
      expect(api.ticketReads).toEqual([]);
      await visibility('visible');
      await settle(5_000);
      api.ticketReads.length = 0;
      leave();
      await pass(11 * 60_000);
      expect(api.ticketReads).toEqual([]);
      store.followTickets();
      await settle(5_000);
      expect(api.ticketReads).toEqual([null]);
    });

    it('se non riesce si riprova dopo altri 5 minuti, non a ogni controllo', async () => {
      api.errors.set('tickets:w1', new ApiError('guasto', 500));
      const before = api.count('tickets:w1');
      await pass(16 * 60_000);
      expect(api.count('tickets:w1') - before).toBe(3);
    });

    it('se non riesce dopo letture parziali vale lo stesso', async () => {
      api.emit({ type: 'changed', repo: 'a', what: 'refs' });
      await settle(5_000);
      expect(api.ticketReads).toEqual([['a']]);
      api.errors.set('tickets:w1', new ApiError('guasto', 500));
      const before = api.count('tickets:w1');
      await pass(16 * 60_000);
      expect(api.count('tickets:w1') - before).toBeLessThanOrEqual(4);
    });
  });

  it('una lettura dei ticket non riuscita non si ripete da sola all\'infinito', async () => {
    api.errors.set('tickets:w1', new ApiError('L\'espressione dei ticket non è valida', 400, 'invalid'));
    const store = await started(api);
    store.followTickets();
    await settle(10_000);
    expect(api.count('tickets:w1')).toBe(1);
    expect(store.ticketsError()).toBe('L\'espressione dei ticket non è valida');
    api.errors.clear();
    api.list[0]!.ticketPattern = 'S3-\\d+';
    api.emit({ type: 'workspaces' });
    await settle(5_000);
    expect(store.ticketsError()).toBeNull();
    expect(store.tickets()).toEqual([]);
  });

  it('riordinare i workspace non cambia quello che si ritrova al nuovo avvio, anche se non lo si era mai scelto', async () => {
    const store = await started(api);
    await store.moveWorkspace('w1', null);
    await settle(1000);
    const again = await started(api);
    expect(again.workspaces().map((w) => w.id)).toEqual(['w2', 'w1']);
    expect(again.active()?.id).toBe('w1');
  });

  it('moveTab riordina le tab', async () => {
    const store = await started(api);
    for (const id of ['a', 'b', 'c']) store.openRepo(id);
    store.moveTab('c', 0);
    expect(store.tabs()).toEqual(['c', 'a', 'b']);
    store.moveTab('c', -1);
    expect(store.tabs()).toEqual(['c', 'a', 'b']);
  });
});
