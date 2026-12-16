import { FakeApi, changes, repo, status, workspace } from '../testing/fake-api';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { Sidebar } from './sidebar';

describe('Sidebar', () => {
  let api: FakeApi;
  const names = (page: Page<Sidebar>) => page.all('li .name').map(textOf);

  beforeEach(() => {
    api = new FakeApi();
    api.add(workspace('w1'), [
      repo('core', { folder: 'libs/core' }),
      repo('core-wt', { main: 'core' }),
      repo('jdbc'),
      repo('p1', { name: 'portal', path: '/progetti/s2/portal' }),
      repo('p2', { name: 'portal', folder: 'smi/portal', path: '/progetti/s2/smi/portal' }),
    ], [
      status('core', { otherAhead: 1 }), status('core-wt', { branch: 'feature/S3-704', otherAhead: 1 }), status('jdbc', { files: changes(2), stash: 1 }),
      status('p1', { pending: 'rebase' }), status('p2', { ahead: 2, branch: 'hotfix' }),
    ]);
  });
  afterEach(cleanup);

  it('due repository "portal" mostrano anche la cartella', async () => {
    const page = await render(Sidebar, api);
    const rows = page.all('li').map(textOf);
    expect(rows.filter((r) => r.startsWith('portal'))).toEqual([expect.stringMatching(/^portal s2 /), expect.stringMatching(/^portal smi /)]);
    expect(rows.find((r) => r.startsWith('jdbc'))).not.toContain('progetti');
  });

  it('i worktree stanno sotto il loro repository', async () => {
    const page = await render(Sidebar, api);
    expect(names(page).slice(0, 3)).toEqual(['core', 'feature/S3-704', 'jdbc']);
    expect(page.all('li')[1]!.className).toContain('linked');
  });

  it('la ricerca trova per nome, cartella e branch; i filtri sono Da inviare, Modificati, Con stash, In sospeso', async () => {
    const page = await render(Sidebar, api);
    await page.type('input[type=search]', 'JDB');
    expect(names(page)).toEqual(['jdbc']);
    await page.type('input[type=search]', 'libs');
    expect(names(page)).toEqual(['core']);
    await page.type('input[type=search]', 's3-704');
    expect(names(page)).toEqual(['feature/S3-704']);
    expect(textOf(page.all('li')[0])).toContain('worktree di core');
    await page.type('input[type=search]', '');
    const filters = page.all('[role=group] button');
    expect(filters.map(textOf)).toEqual(['Da inviare 2', 'Modificati 1', 'Con stash 1', 'In sospeso 1']);
    await page.click(filters[0]!);
    expect(filters[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(names(page)).toEqual(['core', 'portal']);
    await page.click(filters[3]!);
    expect(page.store.filter()).toBe('pending');
    expect(names(page)).toEqual(['portal']);
    await page.click(filters[3]!);
    expect(names(page).length).toBe(5);
  });

  it('un preferito sale in cima e ci resta dopo un nuovo avvio', async () => {
    const page = await render(Sidebar, api);
    await page.click(page.byText('button', 'Aggiungi jdbc ai preferiti'));
    await vi.waitFor(() => expect(api.list[0]!.favorites).toEqual(['/progetti/w1/jdbc']));
    expect(names(page)[0]).toBe('jdbc');
    const again = await render(Sidebar, api);
    expect(names(again)[0]).toBe('jdbc');
    expect(again.byText('button', 'Togli jdbc dai preferiti').getAttribute('aria-pressed')).toBe('true');
  });

  it('un repository che non si legge mostra il motivo e non entra nei filtri', async () => {
    api.statusBy.get('w1')![2] = status('jdbc', { error: 'Impossibile leggere lo stato del repository', files: changes(2) });
    const page = await render(Sidebar, api);
    expect(textOf(page.all('li')[2])).toContain('jdbc errore Impossibile leggere lo stato del repository');
    expect(page.byText('[role=group] button', 'Modificati').textContent).toContain('0');
  });

  it('un nome di branch "<img src=x onerror=…>" compare come testo', async () => {
    const name = '<img src=x onerror=alert(1)>';
    api.statusBy.get('w1')![2] = status('jdbc', { branch: name });
    const page = await render(Sidebar, api);
    expect(textOf(page.el)).toContain(name);
    expect(page.all('img').length).toBe(0);
  });

  it('le righe compaiono subito, nell\'ordine dell\'elenco, e lo stato si aggiunge quando arriva', async () => {
    const release = api.hold('status:w1');
    const page = await render(Sidebar, api);
    const before = page.all('li');
    expect(before.length).toBe(5);
    release();
    await page.settle();
    expect(page.all('li')).toEqual(before);
    expect(textOf(page.el)).toContain('±2');
  });

  it('da tastiera: freccia giù dalla ricerca, frecce tra le righe, Invio apre il primo risultato', async () => {
    const page = await render(Sidebar, api);
    const search = page.all('input[type=search]')[0]!;
    search.focus();
    await page.key(search, { key: 'ArrowDown' });
    const open = page.all('li button.open');
    expect(document.activeElement).toBe(open[0]);
    await page.key(open[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(open[1]);
    expect(open.filter((b) => b.tabIndex === 0)).toEqual([open[1]]);
    await page.type('input[type=search]', 'hotfix');
    await page.key(search, { key: 'Enter' });
    expect(page.store.activeTab()).toBe('p2');
    expect(page.all('li button.open')[0]!.getAttribute('aria-current')).toBe('true');
    await page.key(search, { key: 'Escape' });
    expect(page.store.query()).toBe('');
  });
});
