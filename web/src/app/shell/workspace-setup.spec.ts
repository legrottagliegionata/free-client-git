import { ApiError } from '../core/api';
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

  it('la cartella indicata è scelta da sola se non ci sono sottocartelle da proporre, altrimenti resta da confermare', async () => {
    const api = new FakeApi();
    const itself = workspace('p9', { name: 's3', roots: ['/progetti/s3'] });
    api.proposals = [itself];
    const page = await render(WorkspaceSetup, api);
    const checked = async () => {
      await page.type('input[name=folder]', '/progetti/s3/');
      await page.click(page.byText('button', 'Cerca'));
      return (page.all('input[type=checkbox]') as HTMLInputElement[]).map((b) => b.checked);
    };
    expect(await checked()).toEqual([true]);
    expect(textOf(page.el)).toContain('questa cartella');
    api.proposals = [workspace('p1', { name: 'smi', roots: ['/progetti/s3/smi'] }), itself];
    expect(await checked()).toEqual([true, false]);
  });

  it('riconosce la cartella indicata anche se il server la scrive in un altro modo', async () => {
    const api = new FakeApi();
    api.proposals = [workspace('p1', { name: 'smi', roots: ['C:\\Progetti\\s3\\smi'] }), workspace('p9', { name: 's3', roots: ['C:\\Progetti\\s3'] })];
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', 'c:/progetti/s3');
    await page.click(page.byText('button', 'Cerca'));
    expect((page.all('input[type=checkbox]') as HTMLInputElement[]).map((b) => b.checked)).toEqual([true, false]);
  });

  it('senza proposte suggerisce la cartella che contiene quella indicata', async () => {
    const api = new FakeApi();
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '/progetti/s3/synergy3-core');
    await page.click(page.byText('button', 'Cerca'));
    api.proposals = [workspace('p1', { name: 's3', roots: ['/progetti/s3'] })];
    await page.click(page.byText('button', 'Cerca in /progetti/s3'));
    expect((page.all('input[name=folder]')[0] as HTMLInputElement).value).toBe('/progetti/s3');
    expect(page.all('input[type=checkbox]').length).toBe(1);
  });

  it('se la cartella non si legge dice il motivo', async () => {
    const api = new FakeApi();
    api.errors.set('propose', new ApiError('La cartella non si può leggere', 400, 'invalid'));
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '/sbagliata');
    await page.click(page.byText('button', 'Cerca'));
    expect(textOf(page.el)).toContain('La cartella non si può leggere');
  });

  it('"Scegli…" riempie il campo e cerca; annullando non cambia nulla, e un errore si legge', async () => {
    const api = new FakeApi();
    api.proposals = [workspace('p1', { name: 's2' })];
    api.folders = ['/progetti/à b', null];
    const page = await render(WorkspaceSetup, api);
    await page.click(page.byText('button', 'Scegli…'));
    expect((page.all('input[name=folder]')[0] as HTMLInputElement).value).toBe('/progetti/à b');
    expect(page.all('input[type=checkbox]').length).toBe(1);
    await page.click(page.byText('button', 'Scegli…'));
    expect(page.all('input[type=checkbox]').length).toBe(1);
    expect(api.count('propose')).toBe(1);
    api.errors.set('chooseFolder', new ApiError('La finestra è già aperta', 409));
    await page.click(page.byText('button', 'Scegli…'));
    expect(textOf(page.el)).toContain('La finestra è già aperta');
  });

  it('è in corso solo il pulsante premuto, che non perde il fuoco', async () => {
    const api = new FakeApi();
    api.proposals = [workspace('p1', { name: 's2' })];
    const page = await render(WorkspaceSetup, api);
    const busy = () => page.all('[aria-busy=true]').map(textOf);
    const press = async (text: string, held: string) => {
      const release = api.hold(held);
      const button = page.byText('button', text);
      button.focus();
      await page.click(button);
      await page.click(button);
      const seen = [busy(), document.activeElement === button, api.count(held)];
      release();
      await page.settle();
      return seen;
    };
    api.folders = [null];
    expect(await press('Scegli', 'chooseFolder')).toEqual([['Scegli…'], true, 1]);
    await page.type('input[name=folder]', '/progetti');
    expect(await press('Cerca', 'propose')).toEqual([['Cerca'], true, 1]);
    expect(await press('Crea 1 workspace', 'saveWorkspaces')).toEqual([['Crea 1 workspace'], true, 1]);
    expect(busy()).toEqual([]);
  });

  it('le proposte hanno colori diversi tra loro e da quelli dei workspace che ci sono già', async () => {
    const api = new FakeApi();
    for (const id of ['w1', 'w2']) api.add(workspace(id));
    api.proposals = [workspace('p0', { roots: ['/progetti/w2'] }), ...['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((id) => workspace(id))];
    const page = await render(WorkspaceSetup, api);
    await page.type('input[name=folder]', '/progetti');
    await page.click(page.byText('button', 'Cerca'));
    expect(page.all('app-workspace-mark').map((mark) => mark.getAttribute('data-color'))).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });

  it('dove non si può scegliere una cartella il pulsante non c\'è', async () => {
    const api = new FakeApi();
    api.folders = null;
    const page = await render(WorkspaceSetup, api);
    expect(textOf(page.el)).not.toContain('Scegli…');
  });

  it('la cartella indicata all\'avvio è già cercata, una volta sola', async () => {
    const api = new FakeApi();
    api.folder.set('/progetti');
    api.proposals = [workspace('p1', { name: 's2' })];
    const page = await render(WorkspaceSetup, api);
    expect((page.all('input[name=folder]')[0] as HTMLInputElement).value).toBe('/progetti');
    expect(page.all('input[type=checkbox]').length).toBe(1);
    expect(api.folder()).toBeNull();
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
    expect(textOf(page.el)).toContain('meno di due repository');
  });
});
