import { TestBed } from '@angular/core/testing';
import { changes, FakeApi, repo, status, workspace } from '../testing/fake-api';
import { Api } from './api';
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

  beforeEach(() => {
    vi.useFakeTimers();
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b'), repo('c')]);
    api.add(workspace('w2'), [repo('x'), repo('y')]);
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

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
    expect([...store.status().keys()]).toEqual(['x', 'y']);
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
