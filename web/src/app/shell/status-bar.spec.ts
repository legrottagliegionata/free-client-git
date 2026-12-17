import { FakeApi, repo, workspace } from '../testing/fake-api';
import { cleanup, render, textOf } from '../testing/render';
import { KEYS, SHORTCUTS } from '../core/keys';
import { StatusBar } from './status-bar';

describe('StatusBar', () => {
  let api: FakeApi;
  beforeEach(() => { api = new FakeApi(); });
  afterEach(cleanup);

  it('dice quanti repository e worktree ci sono e se il fetch automatico è attivo', async () => {
    api.add(workspace('w1'), [repo('a'), repo('b'), repo('a-wt', { main: 'a' })]);
    api.add(workspace('w2', { autoFetchMinutes: 15 }), [repo('x')]);
    const page = await render(StatusBar, api);
    expect(textOf(page.el)).toBe('Pronto 2 repository, 1 worktree Fetch automatico spento');
    page.store.selectWorkspace('w2');
    await page.settle();
    expect(textOf(page.el)).toBe('Pronto 1 repository Fetch automatico ogni 15 minuti');
  });

  it('un pulsante apre l\'elenco delle scorciatoie, lo stesso da cui si leggono altrove', async () => {
    api.add(workspace('w1'), [repo('a')]);
    const page = await render(StatusBar, api);
    await page.click(page.byText('button', 'Scorciatoie da tastiera'));
    const dialog = page.all('[role=dialog]')[0]!;
    expect(SHORTCUTS.length).toBeGreaterThanOrEqual(5);
    expect([...dialog.querySelectorAll('dt')].map(textOf)).toEqual(SHORTCUTS.map((s) => s.what));
    expect([...dialog.querySelectorAll('dd')].map(textOf)).toEqual(SHORTCUTS.map((s) => s.keys.join(' ')));
    expect(SHORTCUTS.flatMap((s) => s.keys)).toContain(KEYS.search);
  });

  it('dice quando legge, senza numeri finché non li sa, e quando il server non risponde', async () => {
    api.add(workspace('w1'), [repo('a')]);
    const release = api.hold('repos:w1');
    const page = await render(StatusBar, api);
    expect(textOf(page.el)).toBe('Lettura in corso Fetch automatico spento');
    release();
    await page.settle();
    expect(textOf(page.el)).toContain('Pronto 1 repository');
    api.down = true;
    api.drop();
    await page.settle();
    expect(textOf(page.el)).toContain('Non collegato 1 repository');
  });
});
