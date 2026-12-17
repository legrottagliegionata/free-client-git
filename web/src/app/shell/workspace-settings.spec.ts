import { DialogRef } from '@angular/cdk/dialog';
import { Subject } from 'rxjs';
import { ApiError } from '../core/api';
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

  describe('repository che stanno altrove', () => {
    const add = async (page: Page<WorkspaceSettings>, path: string) => { await page.type('input[name=repository]', path); await page.click(page.byText('button', 'Aggiungi repository')); };
    const added = (page: Page<WorkspaceSettings>) => page.all('.added li').map(textOf);

    it('si aggiungono con il percorso, o scegliendo la cartella, e si salvano con gli altri', async () => {
      api.found.set('/altrove/docs', { id: 'docs', path: '/altrove/docs', name: 'docs' });
      api.found.set('/altrove/cli', { id: 'cli', path: '/altrove/cli', name: 'cli' });
      const page = await open();
      await add(page, '/altrove/docs');
      expect(added(page).some((row) => row.includes('/altrove/docs'))).toBe(true);
      expect((page.all('input[name=repository]')[0] as HTMLInputElement).value).toBe('');
      api.folders = ['/altrove/cli'];
      await page.click(page.all('.repositories app-choose-folder button')[0]!);
      await save(page);
      expect(api.list[0]!.extra).toEqual(['/altrove/x', '/altrove/docs', '/altrove/cli']);
      expect(api.list[0]!.roots).toEqual(['/progetti/w1']);
    });

    it('uno aggiunto per sbaglio si toglie; uno che adesso non si trova si vede, e si può togliere', async () => {
      api.found.set('/altrove/docs', { id: 'docs', path: '/altrove/docs', name: 'docs' });
      const page = await open();
      await add(page, '/altrove/docs');
      expect(added(page)).toEqual([expect.stringMatching(/\/altrove\/x.*non si trova/), expect.stringContaining('/altrove/docs')]);
      await page.click(page.byText('button', 'Togli il repository /altrove/docs'));
      await page.click(page.byText('button', 'Togli il repository /altrove/x'));
      await save(page);
      expect(api.list[0]!.extra).toEqual([]);
    });

    it('se non è un repository, o c\'è già, lo si dice e non si aggiunge nulla', async () => {
      api.found.set('/collegamento', { id: 'a', path: '/collegamento', name: 'a' });
      const page = await open();
      for (const [path, words] of [['relativo', 'percorso completo'], ['/una/cartella', 'non è un repository git'], ['/collegamento', 'a è già in questo workspace']]) {
        await add(page, path!);
        expect([path, textOf(page.all('.repositories > .error')[0])]).toEqual([path, expect.stringContaining(words!)]);
        expect((page.all('input[name=repository]')[0] as HTMLInputElement).value).toBe(path);
      }
      await save(page);
      expect(api.count('saveWorkspaces')).toBe(0);
    });

    it('uno escluso si riprende invece di aggiungerlo', async () => {
      api.list[0]!.excluded = ['/progetti/w1/c'];
      api.reposBy.set('w1', [repo('a'), repo('b')]);
      api.found.set('/progetti/w1/c', { id: 'c', path: '/progetti/w1/c', name: 'c' });
      const page = await open();
      await add(page, '/progetti/w1/c');
      await save(page);
      expect([api.list[0]!.excluded, api.list[0]!.extra]).toEqual([[], ['/altrove/x']]);
    });
  });

  describe('eliminare il workspace', () => {
    const question = (page: Page<WorkspaceSettings>) => page.all('[role=dialog]')[0];
    const remove = (page: Page<WorkspaceSettings>) => page.click(page.byText('.dialog-foot button', 'Elimina workspace'));

    it('chiede conferma dicendo che i repository restano, e poi toglie solo lui', async () => {
      const page = await open();
      page.store.openRepo('a');
      await remove(page);
      expect(textOf(question(page))).toContain('Synergy3');
      expect(textOf(question(page))).toContain('I repository non si toccano');
      expect(api.count('saveWorkspaces')).toBe(0);
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      expect([api.list.map((w) => w.id), close.mock.calls.length]).toEqual([['w1', 'w2'], 0]);
      await remove(page);
      await page.click(page.byText('[role=dialog] button', 'Elimina workspace'));
      expect(api.list.map((w) => w.id)).toEqual(['w2']);
      expect(page.store.active()?.id).toBe('w2');
      expect(close).toHaveBeenCalled();
      // Il salvataggio delle tab ancora in attesa non lo fa ricomparire.
      await vi.waitFor(() => expect(api.uiChanges.length).toBeGreaterThan(0));
      expect(api.uiChanges.flatMap((change) => Object.keys(change.workspaces ?? {}))).not.toContain('w1');
    });

    it('se non si riesce a salvare lo dice, e il workspace resta', async () => {
      const page = await open();
      api.errors.set('saveWorkspaces', new ApiError('Disco pieno', 500));
      await remove(page);
      await page.click(page.byText('[role=dialog] button', 'Elimina workspace'));
      expect(textOf(page.all('[role=alert]')[0])).toContain('Disco pieno');
      expect([page.store.active()?.id, close.mock.calls.length]).toEqual(['w1', 0]);
    });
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
