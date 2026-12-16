import { FakeApi, workspace } from '../testing/fake-api';
import { cleanup, render, textOf } from '../testing/render';
import { WorkspaceSetup } from './workspace-setup';

describe('WorkspaceSetup', () => {
  afterEach(cleanup);

  it('alla prima apertura propone i workspace trovati e salva solo quelli confermati', async () => {
    const api = new FakeApi();
    api.proposals = [workspace('p1', { name: 's2' }), workspace('p2', { name: 's3' }), workspace('p3', { name: 'galileo' })];
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '/progetti');
    await page.click(page.byText('button', 'Cerca'));
    const boxes = page.all('input[type=checkbox]') as HTMLInputElement[];
    expect(boxes.map((b) => b.checked)).toEqual([true, true, true]);
    await page.click(boxes[0]!);
    const name = page.all('input[name=name]')[1] as HTMLInputElement;
    name.value = 'Synergy3';
    name.dispatchEvent(new Event('input'));
    expect(api.list).toEqual([]);
    await page.click(page.byText('button', 'Crea 2 workspace'));
    expect(api.list.map((w) => w.name)).toEqual(['Synergy3', 'galileo']);
    expect(page.store.active()?.name).toBe('Synergy3');
  });

  it('si aggiunge ai workspace esistenti e segna quelli già presenti', async () => {
    const api = new FakeApi();
    api.add(workspace('w1', { name: 'Synergy3', done: { x: { y: 'z' } } }));
    api.proposals = [workspace('p1', { roots: ['/progetti/w1'] }), workspace('p2', { name: 'galileo' })];
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '/progetti');
    await page.click(page.byText('button', 'Cerca'));
    expect(textOf(page.el)).toContain('già nel workspace Synergy3');
    await page.click(page.byText('button', 'Crea 1 workspace'));
    expect(api.list.map((w) => w.name)).toEqual(['Synergy3', 'galileo']);
    expect(api.list[0]!.done).toEqual({ x: { y: 'z' } });
  });

  it('chiede un percorso completo e dice se non trova nulla', async () => {
    const api = new FakeApi();
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '~/progetti');
    await page.click(page.byText('button', 'Cerca'));
    expect(api.count('propose')).toBe(0);
    expect(textOf(page.el)).toContain('percorso completo');
    await page.type('input[name=folder]', '/vuota');
    await page.click(page.byText('button', 'Cerca'));
    expect(textOf(page.el)).toContain('Nessuna sottocartella');
  });
});
