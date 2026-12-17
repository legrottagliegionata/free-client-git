import { FakeApi, changes, repo, status, workspace } from '../testing/fake-api';
import { cleanup, countersOf, render, textOf } from '../testing/render';
import { fitTabs, WorkspaceTabs } from './workspace-tabs';

describe('WorkspaceTabs', () => {
  afterEach(cleanup);

  it('fitTabs tiene quelle che entrano, nell\'ordine, e sempre quella attiva', () => {
    expect(fitTabs([100, 100, 100], 300, 0, 50)).toEqual([0, 1, 2]);
    expect(fitTabs([100, 100, 100, 100], 360, 0, 50)).toEqual([0, 1, 2]);
    expect(fitTabs([100, 100, 100, 100], 360, 3, 50)).toEqual([0, 1, 3]);
    expect(fitTabs([100, 100, 100], 60, 2, 50)).toEqual([2]);
  });

  it('le macrotab in eccesso finiscono nel menù a tendina, mai quella attiva', async () => {
    const api = new FakeApi();
    for (const id of ['Uno', 'Due', 'Tre', 'Quattro', 'Cinque']) api.add(workspace(id));
    api.saved = { active: 'Cinque' };
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    const page = await render(WorkspaceTabs, api);
    expect(page.all('[role=tab] .name').map(textOf)).toEqual(['Uno', 'Due', 'Cinque']);
    await page.click(page.byText('button', 'Altri workspace'));
    expect(page.all('[role=menuitem]').map((item) => item.getAttribute('aria-label'))).toEqual(['Tre', 'Quattro']);
    await page.click(page.byText('[role=menuitem]', 'Quattro'));
    expect(page.store.active()?.id).toBe('Quattro');
    expect(page.all('[role=tab] .name').map(textOf)).toEqual(['Uno', 'Due', 'Quattro']);
  });

  it('ogni macrotab mostra quanti repository hanno commit da inviare e modifiche', async () => {
    const api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b')], [status('a', { ahead: 3 }), status('b', { ahead: 3, files: changes(5) })]);
    api.add(workspace('w2'), [repo('x')]);
    const page = await render(WorkspaceTabs, api);
    const [first, second] = page.all('[role=tab]');
    expect([textOf(first!.querySelector('.name')), countersOf(first)]).toEqual(['w1', ['push 2', 'dirty 1']]);
    expect(first!.getAttribute('aria-selected')).toBe('true');
    expect(first!.getAttribute('aria-label')).toBe('w1, 2 repository con commit da inviare, 1 repository con modifiche');
    expect([textOf(second!.querySelector('.name')), countersOf(second)]).toEqual(['w2', []]);
  });

  it('i workspace hanno colori diversi, e ciascuno tiene il suo dopo uno spostamento e un nuovo avvio', async () => {
    const api = new FakeApi();
    for (const id of ['uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto']) api.add(workspace(id));
    const colors = (all: HTMLElement[]) => new Map(all.map((tab) => [tab.id, tab.querySelector('app-workspace-mark')!.getAttribute('data-color')]));
    const page = await render(WorkspaceTabs, api);
    const before = colors(page.all('[role=tab]'));
    expect(new Set(before.values()).size).toBe(8);
    await page.store.moveWorkspace('otto', 'uno');
    await vi.waitFor(() => expect(api.saved['colors']).toBeDefined());
    const again = await render(WorkspaceTabs, api);
    expect(again.all('[role=tab]')[0]!.id).toBe('ws-otto');
    expect(colors(again.all('[role=tab]'))).toEqual(before);
  });

  it('le frecce spostano il fuoco tra le macrotab, una sola è raggiungibile con Tab', async () => {
    const api = new FakeApi();
    for (const id of ['w1', 'w2', 'w3']) api.add(workspace(id));
    const page = await render(WorkspaceTabs, api);
    const tabs = page.all('[role=tab]');
    expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0]!.focus();
    await page.key(tabs[0]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    await page.key(tabs[1]!, { key: 'End' });
    expect(document.activeElement).toBe(tabs[2]);
    expect(page.store.active()?.id).toBe('w1');
  });
});
