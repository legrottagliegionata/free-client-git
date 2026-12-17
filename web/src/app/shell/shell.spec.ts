import { By } from '@angular/platform-browser';
import { PageVersion } from '../core/page-version';
import { Hint } from '../ui/hint';
import { FakeApi, changes, repo, status, workspace } from '../testing/fake-api';
import { cleanup, render, textOf } from '../testing/render';
import { Shell } from './shell';

describe('Shell', () => {
  let api: FakeApi;
  beforeEach(() => {
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a'), repo('b')]);
    api.add(workspace('w2'), [repo('x')]);
    api.saved = { workspaces: { w1: { tabs: ['a', 'b'], active: 'b' } } };
  });
  afterEach(cleanup);

  it('Cmd+W e Option+W chiudono la tab attiva e annullano l\'azione del browser; sulla Panoramica la annullano soltanto', async () => {
    const page = await render(Shell, api);
    // Con Option il carattere è un altro: conta il tasto fisico.
    expect((await page.key(document.body, { code: 'KeyW', key: 'w', metaKey: true })).defaultPrevented).toBe(true);
    expect(page.store.tabs()).toEqual(['a']);
    expect((await page.key(document.body, { code: 'KeyW', key: '∑', altKey: true })).defaultPrevented).toBe(true);
    expect([page.store.tabs(), page.store.activeTab()]).toEqual([[], 'overview']);
    expect((await page.key(document.body, { code: 'KeyW', key: 'w', metaKey: true })).defaultPrevented).toBe(true);
    expect((await page.key(document.body, { code: 'KeyW', key: 'w', ctrlKey: true })).defaultPrevented).toBe(true);
    expect(page.store.activeTab()).toBe('overview');
  });

  it('tenere premuto Cmd+W chiude una tab sola', async () => {
    const page = await render(Shell, api);
    await page.key(document.body, { code: 'KeyW', metaKey: true });
    expect((await page.key(document.body, { code: 'KeyW', metaKey: true, repeat: true })).defaultPrevented).toBe(true);
    expect(page.store.tabs()).toEqual(['a']);
  });

  it('Cmd+numero e Option+numero cambiano workspace; Option+frecce cambiano tab', async () => {
    const page = await render(Shell, api);
    await page.key(document.body, { code: 'Digit2', metaKey: true });
    expect(page.store.active()?.id).toBe('w2');
    await page.key(document.body, { code: 'Digit1', altKey: true });
    expect(page.store.active()?.id).toBe('w1');
    await page.key(document.body, { code: 'ArrowRight', altKey: true });
    expect(page.store.activeTab()).toBe('overview');
    await page.key(document.body, { code: 'ArrowLeft', altKey: true });
    expect(page.store.activeTab()).toBe('b');
    await page.key(document.body, { code: 'ArrowLeft', altKey: true, shiftKey: true });
    expect(page.store.tabs()).toEqual(['b', 'a']);
  });

  it('mentre si scrive, Option resta al testo', async () => {
    const page = await render(Shell, api);
    const search = page.all('input[type=search]')[0]!;
    for (const code of ['ArrowLeft', 'Digit2']) expect((await page.key(search, { code, altKey: true })).defaultPrevented).toBe(false);
    expect([page.store.active()?.id, page.store.activeTab()]).toEqual(['w1', 'b']);
  });

  it('Cmd+T porta alla ricerca, anche con la barra laterale chiusa', async () => {
    const page = await render(Shell, api);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyT', metaKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(page.all('input[type=search]')[0]);
    page.store.setSidebar(false);
    await page.settle();
    expect(page.all('app-sidebar').length).toBe(0);
    (document.activeElement as HTMLElement).blur();
    expect((await page.key(document.body, { code: 'KeyT', metaKey: true })).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(page.all('input[type=search]')[0]);
    expect(page.all('app-sidebar').length).toBe(1);
  });

  it('scrivere nella ricerca con la barra laterale chiusa la riapre, e Invio apre il primo risultato', async () => {
    const page = await render(Shell, api);
    page.store.setSidebar(false);
    await page.settle();
    await page.type('input[type=search]', 'a');
    expect(page.all('li .name').map(textOf)).toEqual(['a']);
    await page.key(page.all('input[type=search]')[0]!, { key: 'Enter' });
    expect(page.store.activeTab()).toBe('a');
  });

  it('la tab di un worktree si intitola al suo repository, con branch e contatori letti per nome', async () => {
    api.reposBy.set('w1', [repo('a'), repo('a-704', { main: 'a' })]);
    api.statusBy.set('w1', [status('a'), status('a-704', { branch: 'feature/S3-704', upstream: 'origin/feature/S3-704', ahead: 2, files: changes(1) })]);
    api.saved = { workspaces: { w1: { tabs: ['a-704'], active: 'a-704' } } };
    const page = await render(Shell, api);
    const panel = page.all('#tab-panel')[0]!;
    expect(textOf(panel.querySelector('h1'))).toBe('a a-704');
    expect(textOf(panel.querySelector('header'))).toContain('feature/S3-704 origin/feature/S3-704');
    expect(textOf(panel.querySelector('header .primary'))).toBe('Push 2');
    expect(textOf(panel.querySelector('app-segments label'))).toBe('Modifiche 1');
  });

  it('finché l\'elenco non arriva lo dice, senza numeri che sembrano veri', async () => {
    const release = api.hold('repos:w1');
    const page = await render(Shell, api);
    expect(textOf(page.all('#tab-panel')[0])).toContain('Lettura dei repository');
    expect(page.all('[role=group] button').map(textOf)).toEqual(['Da inviare –', 'Modificati –', 'Con stash –', 'In sospeso –']);
    release();
    await page.settle();
    expect(textOf(page.all('[role=group] button')[0])).toBe('Da inviare 0');
  });

  it('con un dialogo aperto le scorciatoie non agiscono sotto, ma la finestra non si chiude', async () => {
    const page = await render(Shell, api);
    await page.click(page.byText('button', 'Impostazioni'));
    expect(page.all('[role=dialog]').length).toBe(1);
    expect((await page.key(page.all('[role=dialog]')[0]!, { code: 'KeyW', metaKey: true })).defaultPrevented).toBe(true);
    expect(page.store.tabs()).toEqual(['a', 'b']);
  });

  it('Esc chiude ogni dialogo anche dopo un clic sul suo testo; con modifiche in sospeso chiede conferma', async () => {
    const page = await render(Shell, api);
    for (const name of ['Impostazioni', 'Aggiungi workspace']) {
      await page.click(page.byText('button', name));
      expect(page.all('[role=dialog]').length, name).toBe(1);
      (document.activeElement as HTMLElement).blur(); // un clic sul testo lascia il fuoco al corpo della pagina
      await page.key(document.body, { key: 'Escape', code: 'Escape', keyCode: 27 });
      expect(page.all('[role=dialog]').length, name).toBe(0);
    }
    await page.click(page.byText('button', 'Impostazioni'));
    await page.type('input[name=name]', 'Mio');
    (document.activeElement as HTMLElement).blur();
    await page.key(document.body, { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(textOf(page.all('[role=dialog]')[0])).toContain('Ci sono modifiche non salvate');
  });

  it('in un dialogo Esc chiude prima il suggerimento, poi il dialogo', async () => {
    const page = await render(Shell, api);
    await page.click(page.byText('button', 'Impostazioni'));
    const button = page.byText('[role=dialog] button', 'Escludi a');
    vi.spyOn(button, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    button.focus();
    await page.settle();
    const seen = () => [page.all('.hint').length, page.all('[role=dialog]').length];
    expect(seen()).toEqual([1, 1]);
    await page.key(button, { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(seen()).toEqual([0, 1]);
    await page.key(button, { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(seen()).toEqual([0, 0]);
  });

  it('ogni pulsante di sola icona ha un suggerimento', async () => {
    const page = await render(Shell, api);
    await page.type('input[type=search]', 'a');
    const hinted = page.fixture.debugElement.queryAll(By.directive(Hint)).map((d) => d.nativeElement as HTMLElement);
    const bare = page.all('.button.bare');
    expect(bare.length).toBeGreaterThan(6);
    expect(bare.filter((button) => !hinted.includes(button)).map((button) => button.getAttribute('aria-label'))).toEqual([]);
  });

  it('durante una lettura il pulsante Aggiorna è in corso e non ne avvia un\'altra', async () => {
    const page = await render(Shell, api);
    const button = page.byText('button', 'Aggiorna');
    const release = api.hold('repos:w1');
    const before = api.count('repos:w1');
    await page.click(button);
    await page.click(button);
    expect([button.getAttribute('aria-busy'), api.count('repos:w1')]).toEqual(['true', before + 1]);
    release();
    await page.settle();
    expect(button.getAttribute('aria-busy')).toBeNull();
  });

  describe('dopo un aggiornamento del programma', () => {
    let reload: ReturnType<typeof vi.spyOn>;
    const meta = document.createElement('meta');
    const notice = (page: { all(selector: string): HTMLElement[] }) => page.all('.strip').map(textOf).filter((text) => text.includes('aggiornato'));
    beforeEach(() => {
      reload = vi.spyOn(PageVersion.prototype, 'reload').mockImplementation(() => {});
      meta.name = 'gitworkspaces-build';
      meta.content = 'vecchia';
      document.head.append(meta);
      api.build = 'vecchia';
    });
    afterEach(() => { meta.remove(); sessionStorage.clear(); });

    it('al ricollegamento la finestra si ricarica da sola, una volta; con la stessa build no', async () => {
      const page = await render(Shell, api);
      const reconnect = async () => {
        api.drop();
        await vi.waitFor(() => expect(api.streams()).toBe(0));
        await vi.waitFor(() => expect(api.streams()).toBe(1), 3_000);
        await page.settle();
      };
      await reconnect();
      expect([reload.mock.calls.length, notice(page)]).toEqual([0, []]);
      api.build = 'nuova';
      await reconnect();
      await reconnect();
      expect(reload).toHaveBeenCalledTimes(1);
    }, 10_000);

    it('se ricaricando non cambia nulla non ci riprova: lo dice e basta', async () => {
      api.build = 'nuova';
      await render(Shell, api);
      expect(reload).toHaveBeenCalledTimes(1);
      const page = await render(Shell, api);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(notice(page).length).toBe(1);
      await page.click(page.byText('button', 'Ricarica'));
      expect(reload).toHaveBeenCalledTimes(2);
    });

    it('con un dialogo aperto o un testo in corso non si ricarica: mostra un avviso con "Ricarica"', async () => {
      for (const start of ['dialogo', 'testo'] as const) {
        api.build = 'vecchia';
        const page = await render(Shell, api);
        if (start === 'dialogo') await page.click(page.byText('button', 'Impostazioni'));
        else page.all('input[type=search]')[0]!.focus();
        api.build = 'nuova';
        api.emit({ type: 'alive', build: 'nuova' });
        await page.settle();
        expect([start, reload.mock.calls.length, notice(page).length]).toEqual([start, 0, 1]);
      }
    });

    it('con la finestra di un\'azione di gruppo aperta, o un\'azione in corso a finestra chiusa, non si ricarica', async () => {
      api.saved = {};
      for (const closed of [false, true]) {
        api.build = 'vecchia';
        const release = api.hold('result:a');
        const page = await render(Shell, api);
        await page.click(page.all('[data-action=fetch]')[0]!);
        if (closed) await page.click(page.byText('[role=dialog] .dialog-foot button', 'Chiudi'));
        expect(page.all('[role=dialog]').length).toBe(closed ? 0 : 1);
        api.build = 'nuova';
        api.emit({ type: 'alive', build: 'nuova' });
        await page.settle();
        expect([closed, reload.mock.calls.length, notice(page).length]).toEqual([closed, 0, 1]);
        release();
        await page.settle();
        cleanup();
        reload = vi.spyOn(PageVersion.prototype, 'reload').mockImplementation(() => {});
      }
    });

    it('un server che non dice la sua build non fa ricaricare', async () => {
      api.build = undefined;
      const page = await render(Shell, api);
      expect([reload.mock.calls.length, notice(page)]).toEqual([0, []]);
    });
  });

  it('con la sessione scaduta dice di riaprire GitWorkspaces dalla sua icona', async () => {
    const page = await render(Shell, api);
    api.expired.set(true);
    await page.settle();
    expect(textOf(page.el)).toContain('Riapri GitWorkspaces dalla sua icona');
    expect(page.all('[role=tab]').length).toBe(0);
  });

  it('senza workspace parte dalla configurazione guidata', async () => {
    api.list = [];
    const page = await render(Shell, api);
    expect(page.all('input[name=folder]').length).toBe(1);
    expect(page.all('[role=tablist]').length).toBe(0);
  });

  it('avviato con una cartella, propone di crearne i workspace anche se ce ne sono già', async () => {
    api.folder.set('/altri');
    api.proposals = [workspace('p1', { name: 'nuovo', roots: ['/altri/nuovo'] })];
    const page = await render(Shell, api);
    expect(page.all('[role=dialog] app-workspace-setup').length).toBe(1);
    expect((page.all('input[name=folder]')[0] as HTMLInputElement).value).toBe('/altri');
    await page.click(page.byText('button', 'Crea 1 workspace'));
    expect(page.store.active()?.name).toBe('nuovo');
    expect(page.all('[role=dialog]').length).toBe(0);
  });

  it('il server che non risponde si segnala con un avviso', async () => {
    const page = await render(Shell, api);
    expect(textOf(page.el)).not.toContain('Server non raggiungibile');
    api.down = true;
    api.drop();
    await page.settle();
    expect(textOf(page.all('[role=status]').find((e) => textOf(e).includes('Server non raggiungibile')))).toBeTruthy();
    expect(page.all('[role=tab]').length).toBeGreaterThan(0);
    expect(textOf(page.el)).not.toContain('icona');
    page.store.unreachable.set(true);
    await page.settle();
    expect(textOf(page.all('[role=status]').find((e) => textOf(e).includes('Server non raggiungibile')))).toContain('riapri GitWorkspaces dalla sua icona');
  });

  it('se l\'avvio non riesce mostra il motivo e permette di riprovare', async () => {
    api.down = true;
    const page = await render(Shell, api);
    expect(textOf(page.el)).toContain('non risponde');
    api.down = false;
    await page.click(page.byText('button', 'Riprova'));
    expect(page.all('[role=tab]').length).toBeGreaterThan(0);
  });
});
