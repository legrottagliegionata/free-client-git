import type { ChangeKind } from '../../../../shared/api';
import { ApiError } from '../core/api';
import { branch, inRepo, onRemote, repo, status, ticket, workspace } from '../testing/fake-api';
import { commit, diffOf, FakeGit, file, history, sha } from '../testing/fake-git';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { Shell } from '../shell/shell';

const ROW = 32;

describe('tab di un repository', () => {
  let api: FakeGit;
  let page: Page<Shell>;
  const change = (path: string, index: string, worktree: string) => ({ path, index, worktree });

  beforeEach(() => {
    api = new FakeGit();
    api.add(workspace('w1'), [repo('a'), repo('b')]);
    api.saved = { workspaces: { w1: { tabs: ['a', 'b'], active: 'a' } } };
    api.logs.set('', history(5));
    api.statusBy.set('w1', [status('a', { head: sha(5) }), status('b', { head: sha(5) })]);
    // jsdom non dispone la pagina: il grafo è alto 640 pixel e largo 900.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  });
  afterEach(cleanup);

  const open = async () => { page = await render(Shell, api); await page.settle(); };
  const graph = () => page.all('app-graph [role=listbox]')[0]!;
  const rows = () => page.all('app-graph [role=option]');
  const chosen = () => page.all('app-graph [aria-selected=true]').map((r) => textOf(r.querySelector('.subject')));
  const details = () => textOf(page.all('app-commit-detail h2')[0]);
  const shownFile = () => textOf(page.all('app-file-diff h2')[0]).split(' ,')[0];
  const code = () => page.all('app-diff-view code').map((c) => c.textContent);
  const press = (key: string, target: HTMLElement = graph(), more = {}) => page.key(target, { key, ...more });
  const scrollTo = async (top: number) => { graph().scrollTop = top; graph().dispatchEvent(new Event('scroll')); await page.settle(); };
  /** Come l'osservatore del server: qualcosa è cambiato nel repository. */
  const changed = async (id = 'a', what?: ChangeKind) => { api.emit({ type: 'changed', repo: id, what }); await new Promise((ok) => setTimeout(ok, 200)); await page.settle(); };

  it('con 5.000 commit nel DOM ci sono meno di 100 righe', async () => {
    api.logs.set('', history(5000));
    await open();
    const end = () => parseFloat(graph().querySelector<HTMLElement>('.sheet')!.style.height) - 640;
    for (let n = 0; n < 20; n++) await scrollTo(end());
    const shown = () => rows().map((r) => textOf(r.querySelector('.subject')));
    expect(rows().length).toBeGreaterThan(20);
    expect(rows().length).toBeLessThan(100);
    expect(page.all('app-graph circle').length).toBeLessThan(110);
    expect(shown().at(-1)).toBe('commit 1');
    await scrollTo(ROW * 250);
    expect(shown()).toContain('commit 4750');
    expect(api.asked.map((q) => q.skip ?? 0)).toEqual(Array.from({ length: 17 }, (_, n) => n * 300));
  });

  it('all\'apertura è scelto il commit attuale; senza modifiche si vedono i suoi dettagli e il primo file', async () => {
    await open();
    expect([chosen(), details(), shownFile(), code()]).toEqual([['commit 5'], 'commit 5', '5.txt', ['contenuto di 5.txt']]);
  });

  it('scegliere un branch ricarica il grafo e la scelta viene ricordata', async () => {
    api.refs = ['refs/heads/develop', 'refs/heads/feature/x', 'refs/remotes/origin/develop'];
    api.logs.set('refs/heads/feature/x', [commit(2), commit(1)]);
    await open();
    await page.click(page.byText('app-scope-menu button', 'Tutti i branch'));
    expect(page.all('.panel [role=option]').map(textOf)).toEqual(['Tutti i branch', 'develop attivo', 'feature/x', 'origin/develop remoto']);
    await page.type('.panel input', 'feat');
    expect(page.all('.panel [role=option]').map(textOf)).toEqual(['feature/x']);
    await press('Enter', page.all('.panel input')[0]!);
    expect([rows().length, page.store.graphRef('a'), page.all('.panel').length]).toEqual([2, 'refs/heads/feature/x', 0]);
    await new Promise((ok) => setTimeout(ok, 450));
    expect(api.uiChanges.at(-1)).toMatchObject({ workspaces: { w1: { graph: { a: 'refs/heads/feature/x' } } } });
    cleanup();
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
    await open();
    expect([rows().length, textOf(page.all('app-scope-menu button')[0])]).toEqual([2, 'feature/x']);
  });

  it('il branch scelto che non c\'è più: si torna a tutti i branch e lo si dice', async () => {
    api.saved = { workspaces: { w1: { tabs: ['a'], active: 'a', graph: { a: 'refs/heads/vecchio' } } } };
    await open();
    expect([rows().length, page.store.graphRef('a')]).toEqual([5, null]);
    expect(textOf(page.all('app-graph .strip')[0])).toContain('Il branch vecchio non esiste più');
  });

  it('frecce su e giù cambiano il commit selezionato', async () => {
    await open();
    await press('ArrowDown');
    expect([chosen(), details()]).toEqual([['commit 4'], 'commit 4']);
    expect(graph().getAttribute('aria-activedescendant')).toBe(`commit-${sha(4)}`);
    await press('ArrowDown'); await press('ArrowUp');
    expect(chosen()).toEqual(['commit 4']);
    await press('End');
    expect(chosen()).toEqual(['commit 1']);
    await press('ArrowDown');
    expect(chosen()).toEqual(['commit 1']);
    await press('Home');
    expect(chosen()).toEqual(['commit 5']);
    expect((await press('ArrowDown', graph(), { altKey: true })).defaultPrevented).toBe(false);
  });

  it('Pagina giù scorre e porta la riga scelta in vista; Invio passa ai file', async () => {
    api.logs.set('', history(200));
    api.statusBy.set('w1', [status('a', { head: sha(200) }), status('b')]);
    await open();
    await press('PageDown'); await press('PageDown');
    const at = 200 - Number(chosen()[0]!.split(' ')[1]);
    expect(at).toBeGreaterThan(30);
    expect([graph().scrollTop <= at * ROW, graph().scrollTop + 640 >= (at + 1) * ROW]).toEqual([true, true]);
    await press('Enter');
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('File del commit');
  });

  it('una risposta in ritardo non sostituisce il commit selezionato dopo', async () => {
    await open();
    const release = api.hold(`commit:${sha(4)}`);
    await press('ArrowDown');
    await press('ArrowDown');
    expect(details()).toBe('commit 3');
    release();
    await page.settle();
    expect([chosen(), details(), shownFile()]).toEqual([['commit 3'], 'commit 3', '3.txt']);
  });

  it('una risposta in ritardo non sostituisce il diff del file scelto dopo', async () => {
    api.files.set(sha(5), [file('uno.txt'), file('due.txt')]);
    await open();
    const release = api.hold('diff:due.txt');
    await page.click(page.byText('app-file-list [role=option]', 'due.txt'));
    await page.click(page.byText('app-file-list [role=option]', 'uno.txt'));
    release();
    await page.settle();
    expect([shownFile(), code()]).toEqual(['uno.txt', ['contenuto di uno.txt']]);
  });

  it('commit nuovi in cima: la selezione resta e ciò che si guarda non si sposta', async () => {
    api.logs.set('', history(200));
    api.statusBy.set('w1', [status('a', { head: sha(200) }), status('b')]);
    await open();
    await scrollTo(ROW * 50 + 10);
    await page.click(rows().find((r) => r.textContent!.includes('commit 145'))!);
    api.logs.set('', [commit(202), commit(201), ...history(200)]);
    api.version = 'v2';
    await changed();
    expect([graph().scrollTop, chosen(), details()]).toEqual([ROW * 52 + 10, ['commit 145'], 'commit 145']);
  });

  it('in cima al grafo i commit nuovi si vedono subito', async () => {
    await open();
    api.logs.set('', [commit(6), ...history(5)]);
    api.version = 'v2';
    await changed();
    expect([textOf(rows()[0]!.querySelector('.subject')), graph().scrollTop, chosen()]).toEqual(['commit 6', 0, ['commit 5']]);
  });

  it('se il commit scelto sparisce, per esempio con un amend, si passa a quello attuale', async () => {
    await open();
    api.logs.set('', [{ ...commit(7), parents: [sha(4)], refs: ['HEAD', 'refs/heads/develop'] }, ...history(5).slice(1)]);
    api.version = 'v2';
    await changed();
    expect([chosen(), details()]).toEqual([['commit 7'], 'commit 7']);
  });

  it('tornando alla tab si ritrovano commit, file e posizione', async () => {
    api.logs.set('', history(200));
    await open();
    await scrollTo(ROW * 80);
    await page.click(rows().find((r) => r.textContent!.includes('commit 115'))!);
    page.store.activate('b');
    await page.settle();
    expect(chosen()).not.toEqual(['commit 115']);
    page.store.activate('a');
    await page.settle();
    expect([chosen(), details(), graph().scrollTop]).toEqual([['commit 115'], 'commit 115', ROW * 80]);
  });

  describe('etichette nei dettagli', () => {
    const labels = () => page.all('app-commit-detail .ref').map(textOf);

    it('di un commit del grafo vengono dal grafo: dopo un commit nuovo non dicono più che il branch è lì, senza rileggerlo', async () => {
      await open();
      expect(labels()).toEqual(['develop']);
      const read = api.count(`commit:${sha(5)}`);
      api.logs.set('', [{ ...commit(6), refs: ['HEAD', 'refs/heads/develop'] }, commit(5), ...history(5).slice(1)]);
      api.version = 'v2';
      await changed();
      expect([details(), labels(), api.count(`commit:${sha(5)}`) - read]).toEqual(['commit 5', [], 0]);
    });

    it('di un commit fuori dal grafo si rileggono quando il grafo cambia, senza perdere file e differenze', async () => {
      api.logs.set('refs/heads/altro', [commit(3), commit(2), commit(1)]);
      api.refs = ['refs/heads/develop', 'refs/heads/altro'];
      api.saved = { workspaces: { w1: { tabs: ['a'], active: 'a', graph: { a: 'refs/heads/altro' } } } };
      api.files.set(sha(5), [file('uno.txt'), file('due.txt')]);
      await open();
      await page.click(page.byText('app-file-list [role=option]', 'due.txt'));
      expect([labels(), shownFile()]).toEqual([['develop'], 'due.txt']);
      const [read, diffs] = [api.count(`commit:${sha(5)}`), api.diffed.length];
      api.details.set(sha(5), { refs: ['refs/tags/v1'] });
      api.version = 'v2';
      await changed();
      expect([labels(), shownFile(), api.count(`commit:${sha(5)}`) - read, api.diffed.length - diffs]).toEqual([['v1'], 'due.txt', 1, 0]);
      await changed();
      expect(api.count(`commit:${sha(5)}`) - read).toBe(1);
    });
  });

  it('i dettagli sono sempre del commit scelto: finché non arrivano c\'è solo ciò che dice il grafo', async () => {
    await open();
    const release = api.hold(`commit:${sha(4)}`);
    await press('ArrowDown');
    const text = textOf(page.all('app-commit-detail')[0]);
    expect([chosen(), details(), text.includes('5.txt'), text.includes(sha(4))]).toEqual([['commit 4'], 'commit 4', false, true]);
    expect(page.all('app-diff-view code').length).toBe(0);
    release();
    await page.settle();
    expect(shownFile()).toBe('4.txt');
  });

  it('lasciando la tab prima della risposta, al ritorno i dettagli sono quelli del commit scelto', async () => {
    await open();
    const release = api.hold(`commit:${sha(4)}`);
    page.byText('app-graph [role=option]', 'commit 4').click();
    page.store.activate('b');
    await page.settle();
    release();
    await page.settle();
    page.store.activate('a');
    await page.settle();
    expect([chosen(), details(), shownFile(), code()]).toEqual([['commit 4'], 'commit 4', '4.txt', ['contenuto di 4.txt']]);
  });

  it('nome del file e differenze cambiano insieme', async () => {
    api.files.set(sha(5), [file('uno.txt'), file('due.txt')]);
    await open();
    const release = api.hold('diff:due.txt');
    await page.click(page.byText('app-file-list [role=option]', 'due.txt'));
    expect([shownFile(), code()]).toEqual(['uno.txt', ['contenuto di uno.txt']]);
    await new Promise((ok) => setTimeout(ok, 200));
    await page.settle();
    expect([shownFile(), code()]).toEqual(['due.txt', []]);
    release();
    await page.settle();
    expect([shownFile(), code()]).toEqual(['due.txt', ['contenuto di due.txt']]);
  });

  it('se un altro branch non si riesce a leggere, i commit di quello prima non restano sotto il suo nome', async () => {
    api.refs = ['refs/heads/develop', 'refs/heads/altro'];
    api.logs.set('refs/heads/altro', [commit(2), commit(1)]);
    await open();
    api.errors.set('log', new ApiError('Errore 500', 500));
    await page.click(page.byText('app-scope-menu button', 'Tutti i branch'));
    await page.type('.panel input', 'altro');
    await press('Enter', page.all('.panel input')[0]!);
    expect([rows().length, textOf(page.all('app-scope-menu button')[0]), page.all('app-graph [role=alert]').length]).toEqual([0, 'altro', 1]);
    api.errors.delete('log');
    await page.click(page.byText('app-graph button', 'Riprova'));
    expect(rows().length).toBe(2);
  });

  it('con troppe corsie ogni riga dice quante non si vedono, anche nel suo nome', async () => {
    const tips = Array.from({ length: 40 }, (_, n) => commit(100 - n, { parents: [sha(1)] }));
    api.logs.set('', [...tips, commit(1)]);
    await open();
    const last = rows().find((r) => r.textContent!.includes('commit 68'))!;
    const hidden = textOf(last.querySelector('.crowd'));
    expect(hidden).toMatch(/^\+\d+$/);
    expect(last.getAttribute('aria-label')).toContain(`${hidden.slice(1)} corsie non disegnate`);
    expect(rows()[0]!.querySelector('.crowd')).toBeNull();
  });

  describe('errori', () => {
    const failure = new ApiError('Errore 500', 500);
    const panel = (selector: string) => textOf(page.all(selector)[0]);
    const retry = async (name: string, selector: string) => { api.errors.delete(name); await page.click(page.byText(`${selector} button`, 'Riprova')); };

    it('del grafo, al suo posto, con Riprova', async () => {
      api.errors.set('log', failure);
      await open();
      expect(panel('app-graph [role=alert]')).toContain('Errore 500');
      await retry('log', 'app-graph');
      expect(rows().length).toBe(5);
    });

    it('di un commit, nei dettagli: il grafo resta', async () => {
      api.errors.set(`commit:${sha(5)}`, failure);
      await open();
      expect([panel('app-commit-detail [role=alert]'), rows().length]).toEqual([expect.stringContaining('Errore 500'), 5]);
      await retry(`commit:${sha(5)}`, 'app-commit-detail');
      expect(details()).toBe('commit 5');
    });

    it('di un diff, nel suo riquadro', async () => {
      api.errors.set('diff:5.txt', failure);
      await open();
      expect([panel('app-file-diff [role=alert]'), details()]).toEqual([expect.stringContaining('Errore 500'), 'commit 5']);
      await retry('diff:5.txt', 'app-file-diff');
      expect(code()).toEqual(['contenuto di 5.txt']);
    });
  });

  it('un repository senza commit e un clone parziale hanno un testo, non un vuoto', async () => {
    api.logs.set('', []);
    api.statusBy.set('w1', [status('a', { head: null, branch: 'develop', upstream: null }), status('b')]);
    await open();
    expect(textOf(page.all('app-graph app-empty')[0])).toContain('Nessun commit');
    cleanup();
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
    api.logs.set('', history(5));
    api.shallow = true;
    await open();
    expect(textOf(page.all('app-graph .tail')[0])).toContain('clone parziale');
  });

  it('intestazione: di un branch nuovo, senza commit propri, non si dice che è tutto integrato; come nella panoramica', async () => {
    api.branchList = [branch('feature/x', { state: 'new', upstream: null, missing: 0 })];
    api.statusBy.set('w1', [status('a', { head: sha(5), branch: 'feature/x', upstream: null })]);
    await open();
    expect(api.count('branches')).toBe(1);
    expect(textOf(page.all('app-repo-tab .bar')[0])).not.toContain('tutto in');
  });

  it('intestazione: branch, remoto seguito e commit non ancora nel branch di integrazione, con il suo vero nome', async () => {
    const info = { ref: 'refs/heads/feature/x', sha: sha(5), upstream: null, gone: false, ahead: 0, behind: 0, missing: 4, late: 0, state: 'ahead', hint: null, worktree: null } as const;
    api.branchList = [info];
    api.statusBy.set('w1', [status('a', { head: sha(5), branch: 'feature/x', upstream: 'origin/feature/x', integration: 'refs/remotes/origin/main' }), status('b', { branch: null, head: sha(5) })]);
    await open();
    expect(textOf(page.all('app-repo-tab .bar')[0])).toContain('origin/feature/x 4 non in main');
    page.store.activate('b');
    await page.settle();
    expect(textOf(page.all('app-repo-tab .branch')[0])).toContain(`HEAD staccato su ${sha(5).slice(0, 8)}`);
    expect(rows()[0]!.textContent).toContain('HEAD');
  });

  describe('dettagli', () => {
    it('messaggio, autore e chi ha registrato se è un altro, genitori di un merge', async () => {
      api.details.set(sha(5), {
        body: 'Titolo\n\nprima riga\nseconda <b>riga</b>', parents: [sha(4), sha(2)], committer: { name: 'Marco Riva', email: 'marco@example.com', date: 1_700_000_900 },
        files: [file('src/a/Uno.java', { added: 12, removed: 3 }), file('logo.png', { added: null, removed: null, code: 'A' })],
      });
      await open();
      const text = textOf(page.all('app-commit-detail')[0]);
      for (const part of ['prima riga seconda <b>riga</b>', 'Giulia Leone giulia@example.com Scritto', 'Marco Riva marco@example.com Registrato', 'Unisce 2 commit', `primo genitore, ${sha(4).slice(0, 8)}`, 'File 2 +12 −3']) expect(text).toContain(part);
      expect(page.all('app-file-list [role=option]').map((f) => f.getAttribute('aria-label'))).toEqual(['src/a/Uno.java, modificato, 12 righe aggiunte, 3 tolte', 'logo.png, nuovo']);
      await page.click(page.byText('app-commit-detail .parent', sha(2).slice(0, 8)));
      expect([chosen(), details()]).toEqual([['commit 2'], 'commit 2']);
    });

    it('con molti file c\'è un filtro, che vale per quel commit', async () => {
      api.files.set(sha(5), Array.from({ length: 2000 }, (_, n) => file(`src/file-${n}.ts`)));
      api.files.set(sha(4), Array.from({ length: 20 }, (_, n) => file(`altro-${n}.ts`)));
      await open();
      expect(page.all('app-file-list [role=option]').length).toBeLessThan(100);
      await page.type('app-commit-detail input[type=search]', 'file-199');
      expect(page.all('app-file-list [role=option]').length).toBe(11);
      await press('ArrowDown');
      expect([page.all('app-file-list [role=option]').length, (page.all('app-commit-detail input[type=search]')[0] as HTMLInputElement).value]).toEqual([20, '']);
    });

    it('l\'hash si copia, e si vede se è riuscito', async () => {
      const written: string[] = [];
      let works = true;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { if (!works) throw new Error('no'); written.push(text); } } });
      await open();
      await page.click(page.byText('app-copy button', 'Copia'));
      expect([written, textOf(page.all('app-copy [role=status]')[0])]).toEqual([[sha(5)], 'Copiato']);
      works = false;
      await page.click(page.byText('app-copy button', 'Copia'));
      expect(textOf(page.all('app-copy [role=status]')[0])).toBe('Copia non riuscita');
      Reflect.deleteProperty(navigator, 'clipboard');
    });
  });

  describe('modifiche', () => {
    beforeEach(() => {
      api.statusBy.set('w1', [status('a', { head: sha(5), files: [change('src/Uno.java', 'M', 'M'), change('nuovo.md', '?', '?'), { path: 'dopo.ts', old: 'prima.ts', index: 'R', worktree: '.' }] }), status('b')]);
    });

    it('elenca i file fuori e dentro lo stage; sceglierne uno ne mostra le differenze giuste', async () => {
      await open();
      expect(page.all('app-changes app-file-list').map((list) => [...list.querySelectorAll('[role=option]')].map(textOf))).toEqual([['M Uno.java src', 'N nuovo.md'], ['M Uno.java src', 'R dopo.ts']]);
      expect(api.diffed.at(-1)).toEqual({ path: 'src/Uno.java', source: { staged: false } });
      await page.click(page.byText('app-changes [role=option]', 'dopo.ts'));
      expect(api.diffed.at(-1)).toEqual({ path: 'dopo.ts', old: 'prima.ts', source: { staged: true } });
      expect(page.all('app-changes button').length).toBe(0);
    });

    it('se rileggere il file non riesce lo si dice, con Riprova, e i suoi blocchi non si possono usare', async () => {
      await open();
      api.diffs.set('src/Uno.java', diffOf('+altro'));
      api.errors.set('diff:src/Uno.java', new ApiError('Errore 500', 500));
      await changed();
      const notice = () => textOf(page.all('app-file-diff [role=alert]')[0]);
      expect([code(), notice()]).toEqual([['contenuto di src/Uno.java'], expect.stringContaining('Errore 500')]);
      api.errors.delete('diff:src/Uno.java');
      await page.click(page.byText('app-file-diff button', 'Riprova'));
      expect([code(), notice()]).toEqual([['altro'], '']);
    });

    it('se il file che si guarda cambia, le differenze si aggiornano senza tornare in cima', async () => {
      await open();
      api.diffs.set('src/Uno.java', diffOf('+altro'));
      await changed();
      expect(code()).toEqual(['altro']);
    });

    it('un commit scelto nel grafo porta ai suoi dettagli, e tornando alle modifiche si ritrova il file', async () => {
      await open();
      await page.click(page.byText('app-changes [role=option]', 'nuovo.md'));
      await press('ArrowDown');
      expect([details(), shownFile()]).toEqual(['commit 4', '4.txt']);
      await page.click(page.byText('app-segments label', 'Modifiche'));
      expect(shownFile()).toBe('nuovo.md');
    });
  });

  describe('si rilegge solo ciò che può essere cambiato', () => {
    const GIT = /^(?:log|branches|commit:|diff:)/;
    const reads = () => api.calls.map((c) => c.name).filter((name) => GIT.test(name));
    beforeEach(async () => {
      const ids = 'abcdefgh'.split('');
      api.reposBy.set('w1', ids.map((id) => repo(id)));
      api.statusBy.set('w1', ids.map((id) => status(id, { head: sha(5), files: [change('x.ts', '.', 'M')] })));
      await open();
      api.calls.length = 0;
    });

    it('un git add: lo stato e il file che si guarda, non il grafo né i dettagli', async () => {
      api.statusBy.set('w1', [status('a', { head: sha(5), files: [change('x.ts', 'M', '.')] })]);
      await changed('a', 'index');
      expect(new Set(reads())).toEqual(new Set(['diff:x.ts']));
      expect(page.all('app-changes h2').map(textOf).join()).toContain('In stage');
    });

    it('un commit: il grafo si rilegge', async () => {
      api.logs.set('', [commit(6), ...history(5)]);
      api.version = 'v2';
      await changed('a', 'refs');
      expect(reads()).toContain('log');
      expect(rows().length).toBe(6);
    });

    it('un cambiamento in un altro repository, o in molti: niente', async () => {
      await changed('b', 'refs');
      for (const id of 'cdefgh') api.emit({ type: 'changed', repo: id, what: 'worktrees' });
      await changed('b', 'refs');
      expect(api.count('status:w1')).toBe(0);
      expect(reads()).toEqual([]);
    });
  });

  describe('da un ticket la tab si apre sul suo branch', () => {
    const scope = () => textOf(page.all('app-scope-menu button')[0]);
    const openTicket = async () => { page.store.activate('overview'); page.store.setView('tickets'); await page.settle(); await page.click(page.byText('[data-ticket] .head button', 'Apri in tab')); await page.settle(); };
    beforeEach(() => {
      api.logs.set('refs/heads/feature/S3-1', [commit(9, { parents: [sha(3)], refs: ['refs/heads/feature/S3-1'] }), ...history(5).slice(2)]);
      api.logs.set('refs/remotes/origin/feature/S3-1', [commit(8, { parents: [sha(3)], refs: ['refs/remotes/origin/feature/S3-1'] })]);
      api.refs = ['refs/heads/develop', 'refs/heads/feature/S3-1', 'refs/remotes/origin/feature/S3-1'];
    });

    it('se non è quello attivo, o è solo sul remoto, il grafo mostra quel branch e il suo ultimo commit; anche in una tab già aperta', async () => {
      api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1')), onRemote('b', 'feature/S3-1')])]);
      await open();
      expect([scope(), chosen()]).toEqual(['Tutti i branch', ['commit 5']]);
      await openTicket();
      expect([page.store.activeTab(), scope(), chosen(), details()]).toEqual(['a', 'feature/S3-1', ['commit 9'], 'commit 9']);
      page.store.activate('b');
      await page.settle();
      expect([scope(), chosen(), details()]).toEqual(['origin/feature/S3-1', ['commit 8'], 'commit 8']);
      // Vale per quell'apertura: poi comanda ciò che si sceglie nella tab.
      page.store.activate('a');
      await page.settle();
      await press('ArrowDown');
      page.store.activate('overview');
      await page.settle();
      page.store.openRepo('a');
      await page.settle();
      expect([scope(), chosen()]).toEqual(['feature/S3-1', ['commit 3']]);
    });

    it('se è quello attivo bastano tutti i branch, anche quando nel grafo ne era rimasto un altro', async () => {
      api.statusBy.set('w1', [status('a', { head: sha(5), branch: 'feature/S3-1' }), status('b', { head: sha(5) })]);
      api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1'))])]);
      api.logs.set('refs/heads/develop', [commit(2), commit(1)]);
      api.saved = { workspaces: { w1: { tabs: ['a'], active: 'a', graph: { a: 'refs/heads/develop' } } } };
      await open();
      expect(scope()).toBe('develop');
      await openTicket();
      expect([scope(), chosen(), details()]).toEqual(['Tutti i branch', ['commit 5'], 'commit 5']);
    });
  });

  it('i separatori si spostano da tastiera entro i limiti, e le misure si ricordano', async () => {
    await open();
    const side = page.byText('app-splitter', 'Larghezza');
    expect([side.getAttribute('role'), side.getAttribute('aria-orientation'), side.getAttribute('aria-valuenow')]).toEqual(['separator', 'vertical', '396']);
    await press('ArrowLeft', side);
    expect(page.all('aside')[0]!.style.width).toBe('412px');
    await press('End', side);
    expect(side.getAttribute('aria-valuenow')).toBe(side.getAttribute('aria-valuemax'));
    await press('Home', side);
    await new Promise((ok) => setTimeout(ok, 450));
    expect(api.uiChanges.at(-1)).toMatchObject({ layout: { side: 300, diff: null } });
    await press('Enter', side);
    expect(page.store.layout().side).toBeNull();
  });
});
