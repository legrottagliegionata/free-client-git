import { DialogRef } from '@angular/cdk/dialog';
import { Subject } from 'rxjs';
import { FakeApi, repo, workspace } from '../testing/fake-api';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { WorkspaceSettings } from './workspace-settings';

describe('WorkspaceSettings', () => {
  let api: FakeApi;
  const close = vi.fn();
  const open = () => render(WorkspaceSettings, api, [{ provide: DialogRef, useValue: { close, keydownEvents: new Subject() } }]);
  const save = (page: Page<WorkspaceSettings>) => page.click(page.byText('button', 'Salva'));
  const order = (page: Page<WorkspaceSettings>) => page.all('.repos .name').map(textOf);

  beforeEach(() => {
    close.mockReset();
    api = new FakeApi();
    api.add(workspace('w1', {
      name: 'Synergy3', extra: ['/altrove/x'], favorites: ['/progetti/w1/b'], done: { '/progetti/w1/a': { 'refs/heads/v': 'e'.repeat(40) } },
      integration: { '/progetti/w1/a': 'refs/remotes/origin/main', '/non-mostrato': 'refs/remotes/origin/develop' }, order: ['/progetti/w1/a', '/smontato'],
    }), [repo('a'), repo('b'), repo('c')]);
    api.add(workspace('w2'));
  });
  afterEach(cleanup);

  it('salva solo i campi cambiati e conserva quelli che non mostra', async () => {
    const before = structuredClone(api.list[0]!);
    const page = await open();
    await page.type('input[name=name]', 'Nuovo');
    await save(page);
    expect(api.list[0]).toEqual({ ...before, name: 'Nuovo' });
    expect(close).toHaveBeenCalled();
  });

  it('una modifica fatta altrove a un altro campo resta, insieme alla propria', async () => {
    const page = await open();
    api.list[0]!.favorites = ['/progetti/w1/c'];
    api.list[0]!.autoFetchMinutes = 30;
    await page.type('input[name=name]', 'Nuovo');
    await save(page);
    expect(api.list[0]).toMatchObject({ name: 'Nuovo', favorites: ['/progetti/w1/c'], autoFetchMinutes: 30 });
  });

  it('se un\'altra finestra ha cambiato lo stesso campo non salva e chiede quale tenere', async () => {
    const page = await open();
    api.list[0]!.name = 'Altro';
    await page.type('input[name=name]', 'Mio');
    await save(page);
    expect(api.list[0]!.name).toBe('Altro');
    expect(close).not.toHaveBeenCalled();
    expect(textOf(page.all('[role=alert]')[0])).toContain('nome');
    await page.click(page.byText('button', 'Usa le mie'));
    expect(api.list[0]!.name).toBe('Mio');
    expect(close).toHaveBeenCalled();
  });

  it('si può rinunciare alle proprie modifiche in conflitto', async () => {
    const page = await open();
    api.list[0]!.name = 'Altro';
    await page.type('input[name=name]', 'Mio');
    await save(page);
    await page.click(page.byText('button', 'Tieni quelle'));
    expect((page.all('input[name=name]')[0] as HTMLInputElement).value).toBe('Altro');
    expect(api.list[0]!.name).toBe('Altro');
  });

  it('se il workspace è stato tolto altrove lo dice e non lo ricrea', async () => {
    const page = await open();
    api.list.shift();
    await page.type('input[name=name]', 'Mio');
    await save(page);
    expect(api.list.map((w) => w.id)).toEqual(['w2']);
    expect(textOf(page.all('[role=alert]')[0])).toContain('non esiste più');
  });

  it('l\'ordine si cambia anche da tastiera e il fuoco segue la riga', async () => {
    const page = await open();
    const down = page.byText('button', 'Sposta in giù a');
    down.focus();
    await page.click(down);
    expect(order(page)).toEqual(['b', 'a', 'c']);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Sposta in giù a');
    await save(page);
    // Un percorso non presente adesso (disco scollegato, repository escluso) non si perde.
    expect(api.list[0]!.order).toEqual(['/progetti/w1/b', '/progetti/w1/a', '/progetti/w1/c', '/smontato']);
  });

  it('anche l\'ordine dei workspace si cambia da tastiera', async () => {
    const page = await open();
    const select = page.all('select[name=position]')[0] as HTMLSelectElement;
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await save(page);
    expect(api.list.map((w) => w.id)).toEqual(['w2', 'w1']);
  });

  it('il branch di integrazione si sceglie per repository, e un nome che non esiste non si salva', async () => {
    const page = await open();
    const fields = () => page.all('input[name=integration]') as HTMLInputElement[];
    expect(fields().map((f) => [f.value, f.placeholder])).toEqual([['origin/main', ''], ['', 'origin/develop'], ['', 'origin/develop']]);
    const set = async (n: number, value: string) => { const f = fields()[n]!; f.value = value; f.dispatchEvent(new Event('input')); await page.settle(); };
    await set(0, '');
    await set(1, 'origin/inesistente');
    await save(page);
    expect(close).not.toHaveBeenCalled();
    expect(textOf(page.el)).toContain('non ha un branch remoto origin/inesistente');
    await set(1, 'origin/main');
    await save(page);
    expect(api.list[0]!.integration).toEqual({ '/progetti/w1/b': 'refs/remotes/origin/main', '/non-mostrato': 'refs/remotes/origin/develop' });
  });

  it('il branch automatico è quello vero, anche dopo averne scelto uno a mano', async () => {
    const field = (page: Page<WorkspaceSettings>) => page.all('input[name=integration]')[1] as HTMLInputElement;
    const set = async (page: Page<WorkspaceSettings>, value: string) => { field(page).value = value; field(page).dispatchEvent(new Event('input')); await page.settle(); };
    const page = await open();
    await set(page, 'origin/main');
    await save(page);
    await vi.waitFor(() => expect(page.store.status().get('b')?.integration).toBe('refs/remotes/origin/main'));
    await set(page, '');
    expect(field(page).placeholder).toBe('origin/develop');
  });

  it('rinunciando ai branch in conflitto restano le altre scelte', async () => {
    const page = await open();
    const set = async (n: number, value: string) => { const f = page.all('input[name=integration]')[n] as HTMLInputElement; f.value = value; f.dispatchEvent(new Event('input')); await page.settle(); };
    await set(1, 'origin/main');
    await set(2, 'origin/main');
    api.list[0]!.integration['/progetti/w1/b'] = 'refs/remotes/origin/develop';
    await save(page);
    await page.click(page.byText('button', 'Tieni quelle'));
    expect((page.all('input[name=integration]') as HTMLInputElement[]).map((f) => f.value)).toEqual(['origin/main', 'origin/develop', 'origin/main']);
    await save(page);
    expect(api.list[0]!.integration).toMatchObject({ '/progetti/w1/b': 'refs/remotes/origin/develop', '/progetti/w1/c': 'refs/remotes/origin/main' });
  });

  it('un repository si esclude e si riprende', async () => {
    const page = await open();
    await page.click(page.byText('button', 'Escludi c'));
    expect(order(page)).toEqual(['a', 'b']);
    await save(page);
    expect(api.list[0]!.excluded).toEqual(['/progetti/w1/c']);
    api.reposBy.set('w1', [repo('a'), repo('b')]);
    const again = await open();
    await again.click(again.byText('button', 'Riprendi /progetti/w1/c'));
    await save(again);
    expect(api.list[0]!.excluded).toEqual([]);
  });

  it('le cartelle si aggiungono solo se si possono leggere', async () => {
    const page = await open();
    await page.type('input[name=root]', 'relativa');
    await page.click(page.byText('button', 'Aggiungi cartella'));
    expect(textOf(page.el)).toContain('percorso completo');
    await page.type('input[name=root]', '/progetti/altra');
    await page.click(page.byText('button', 'Aggiungi cartella'));
    await save(page);
    expect(api.list[0]!.roots).toEqual(['/progetti/w1', '/progetti/altra']);
  });

  it('mentre salva il pulsante lo dice, tiene il fuoco e non salva due volte', async () => {
    const page = await open();
    await page.type('input[name=name]', 'Nuovo');
    const release = api.hold('saveWorkspaces');
    const button = page.byText('button', 'Salva') as HTMLButtonElement;
    button.focus();
    await page.click(button);
    await page.click(button);
    expect([button.getAttribute('aria-busy'), button.disabled, document.activeElement]).toEqual(['true', false, button]);
    release();
    await page.settle();
    expect([api.count('saveWorkspaces'), button.getAttribute('aria-busy')]).toEqual([1, null]);
  });

  it('il percorso di un repository si raggiunge anche da tastiera', async () => {
    const page = await open();
    const exclude = page.byText('button', 'Escludi b');
    expect([exclude, page.all('input[name=integration]')[1]!].map((e) => e.getAttribute('aria-description'))).toEqual(['/progetti/w1/b', '/progetti/w1/b']);
    vi.spyOn(exclude, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    exclude.focus();
    await page.settle();
    expect(page.all('.hint').map((hint) => hint.textContent)).toEqual(['Escludi dal workspace\n/progetti/w1/b']);
  });

  it('"Scegli…" aggiunge la cartella scelta', async () => {
    api.folders = ['/altri/progetti'];
    const page = await open();
    await page.click(page.byText('button', 'Scegli…'));
    expect(page.all('.path').map(textOf)).toContain('/altri/progetti');
    await save(page);
    expect(api.list[0]!.roots).toEqual(['/progetti/w1', '/altri/progetti']);
  });

  it('segnala un\'espressione dei ticket o un intervallo non validi senza salvare', async () => {
    const page = await open();
    await page.type('input[name=ticketPattern]', '[');
    await page.click(page.all('input[name=autoFetch]')[0]!);
    await page.type('input[name=minutes]', '0');
    await save(page);
    expect(api.count('saveWorkspaces')).toBe(0);
    expect(page.all('[aria-invalid=true]').map((e) => e.getAttribute('name'))).toEqual(['ticketPattern', 'minutes']);
    await page.type('input[name=ticketPattern]', '[A-Z]+-\\d+');
    await page.type('input[name=minutes]', '15');
    await save(page);
    expect(api.list[0]).toMatchObject({ ticketPattern: '[A-Z]+-\\d+', autoFetchMinutes: 15 });
  });

  it('con modifiche non salvate Annulla chiede conferma', async () => {
    const page = await open();
    await page.type('input[name=name]', 'Mio');
    await page.click(page.byText('button', 'Annulla'));
    expect(close).not.toHaveBeenCalled();
    await page.click(page.byText('button', 'Scarta le modifiche'));
    expect(close).toHaveBeenCalled();
  });
});
