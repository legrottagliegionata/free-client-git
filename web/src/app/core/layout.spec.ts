import { TestBed } from '@angular/core/testing';
import { FakeApi, repo, workspace } from '../testing/fake-api';
import { Api } from './api';
import { Store } from './store';
import { parseUi } from './ui-state';

describe('misure dei riquadri e letture di un repository', () => {
  let api: FakeApi;
  let store: Store;
  const settle = (ms = 0) => new Promise((ok) => setTimeout(ok, ms));
  beforeEach(async () => {
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b')]);
    api.saved = { layout: { side: 420, diff: 'molto' } };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: Api, useValue: api }] });
    store = TestBed.inject(Store);
    await store.start();
    await settle(5);
  });
  afterEach(() => TestBed.resetTestingModule());

  it('le misure salvate si ritrovano, quelle non valide no, e un cambiamento si salva', async () => {
    expect(store.layout()).toEqual({ side: 420, diff: null });
    expect(parseUi({ layout: [-1] }).layout).toEqual({ side: null, diff: null });
    store.setLayout({ diff: 250 });
    expect(store.layout()).toEqual({ side: 420, diff: 250 });
    await settle(450);
    expect(api.saved['layout']).toEqual({ side: 420, diff: 250 });
  });

  it('ogni lettura dello stato si conta, anche se non è cambiato nulla, e solo per quel repository', async () => {
    const [a, b] = [store.readingsOf('a'), store.readingsOf('b')];
    expect(a).toBeGreaterThan(0);
    await store.refresh(['a']);
    expect([store.readingsOf('a'), store.readingsOf('b')]).toEqual([a + 1, b]);
  });
});
