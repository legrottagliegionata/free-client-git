import { Component, viewChild } from '@angular/core';
import { FakeApi, changes, repo, status, workspace } from '../testing/fake-api';
import { cleanup, countersOf, render, textOf, type Page } from '../testing/render';
import { RepoSearch } from './repo-search';
import { Sidebar } from './sidebar';

/** La ricerca sta nella barra in alto, l'elenco di lato: insieme come nella finestra. */
@Component({ imports: [RepoSearch, Sidebar], template: '<app-repo-search [list]="sidebar()" /><app-sidebar />' })
class SearchAndList { protected readonly sidebar = viewChild(Sidebar); }

describe('Sidebar', () => {
  let api: FakeApi;
  const names = (page: Page<unknown>) => page.all('li .name').map(textOf);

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
    const page = await render(SearchAndList, api);
    await page.type('input[type=search]', 'JDB');
    expect(names(page)).toEqual(['jdbc']);
    await page.type('input[type=search]', 'libs');
    expect(names(page)).toEqual(['core']);
    await page.type('input[type=search]', 's3-704');
    // Senza il suo repository sopra, un worktree si presenta con il nome del repository.
    expect(textOf(page.all('li')[0])).toBe('core core-wt feature/S3-704');
    expect(page.all('li button.open')[0]!.getAttribute('aria-label')).toBe('core, worktree core-wt, feature/S3-704');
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

  it('con una ricerca o un filtro dice quanti repository si vedono, e "Mostra tutti" toglie entrambi', async () => {
    const page = await render(SearchAndList, api);
    const summary = () => textOf(page.all('[role=status]')[0]);
    expect(summary()).toBe('');
    await page.type('input[type=search]', 'portal');
    await page.click(page.byText('[role=group] button', 'Da inviare'));
    expect(summary()).toBe('1 di 5 mostrati');
    await page.type('input[type=search]', 'inesistente');
    expect(textOf(page.el)).toContain('Nessun repository corrisponde');
    await page.click(page.byText('button', 'Mostra tutti'));
    expect([page.store.query(), page.store.filter(), names(page).length]).toEqual(['', null, 5]);
    expect(document.activeElement).toBe(page.all('li button.open')[0]);
  });

  it('i preferiti hanno la loro sezione, e il fuoco resta sulla stella appena premuta', async () => {
    const page = await render(Sidebar, api);
    expect(page.all('h2').map(textOf)).toEqual(['Repository 4']);
    const star = page.byText('button', 'Aggiungi core ai preferiti');
    star.focus();
    await page.click(star);
    expect(page.all('h2').map(textOf)).toEqual(['Preferiti', 'Repository 4']);
    expect([...page.all('ul')[0]!.querySelectorAll<HTMLElement>('.name')].map(textOf)).toEqual(['core', 'feature/S3-704']);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Togli core dai preferiti');
  });

  it('i contatori dicono che cosa contano; se sono troppi resta il numero degli altri, e il nome accessibile li dice tutti', async () => {
    api.statusBy.get('w1')![2] = status('jdbc', { ahead: 1, behind: 2, files: changes(3), stash: 4, pending: 'merge' });
    const page = await render(Sidebar, api);
    const row = page.all('li')[2]!;
    expect(countersOf(row)).toEqual(['op merge', 'push 1']);
    expect(textOf(row)).toContain('+3');
    expect(row.querySelector('.open')!.getAttribute('aria-label'))
      .toBe('jdbc, develop, merge non concluso, 1 commit da inviare, 2 commit da ricevere, all’ultimo fetch, 3 file modificati, 4 stash');
  });

  it('se lo spazio non basta il branch perde il prefisso, ma resta intero nel nome accessibile', async () => {
    const long = 'feature/S3-704-cache-in-transazione';
    api.statusBy.set('w1', [
      status('core', { branch: 'feature/x/S3-1', ahead: 1 }), status('core-wt', { branch: long, files: changes(1) }), status('jdbc', { branch: long }),
      status('p1', { branch: 'feature/S3-1' }), status('p2', { branch: 'hotfix', ahead: 1 }),
    ]);
    const page = await render(Sidebar, api);
    const rows = page.all('li');
    expect(rows.map((row) => textOf(row.querySelector(row.className.includes('linked') ? '.name' : '.branch'))))
      .toEqual(['x/S3-1', 'S3-704-cache-in-transazione', 'S3-704-cache-in-transazione', 'feature/S3-1', 'hotfix']);
    expect(rows.slice(0, 3).map((row) => row.querySelector('.open')!.getAttribute('aria-label')))
      .toEqual(['core, feature/x/S3-1, 1 commit da inviare', `${long}, worktree · core-wt, 1 file modificato`, `jdbc, ${long}`]);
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
    expect(countersOf(before[2])).toEqual(['dirty 2', 'stash 1']);
  });

  it('da tastiera: freccia giù dalla ricerca, frecce tra le righe, Invio apre il primo risultato', async () => {
    const page = await render(SearchAndList, api);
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
