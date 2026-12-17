import type { FileChange, Operation, RepoStatus } from '../../../../shared/api';
import { TestBed } from '@angular/core/testing';
import { ApiError } from '../core/api';
import { Drafts } from '../core/drafts';
import { Ops } from '../core/ops';
import { Shell } from '../shell/shell';
import { branch, repo, status, workspace } from '../testing/fake-api';
import { commit, diffOf, FakeGit, history, sha } from '../testing/fake-git';
import { cleanup, dated, render, textOf, type Page } from '../testing/render';
import { QUIET_MS } from '../ui/phase-guard';

const REF = 'refs/heads/feature/x';
const M = (path: string): FileChange => ({ path, index: '.', worktree: 'M' });
const S = (path: string): FileChange => ({ path, index: 'M', worktree: '.' });
const NEW = (path: string): FileChange => ({ path, index: '?', worktree: '?' });

/** Il lavoro quotidiano nella tab di un repository: modifiche, commit, branch e remoto. */
describe('lavorare nella tab di un repository', () => {
  let api: FakeGit;
  let page: Page<Shell>;

  const set = (over: Partial<RepoStatus> = {}) => {
    const before = api.statusBy.get('w1')?.[0] ?? status('a', { head: sha(5), branch: 'feature/x', upstream: 'origin/feature/x' });
    const next = { ...before, ...over };
    const staged = next.files.filter((f) => f.index !== '.' && f.index !== '?').map((f) => `${f.index}${f.path}`).join();
    api.statusBy.set('w1', [{ ...next, ...(staged ? { staged } : { staged: undefined }) }, status('b', { head: sha(5) })]);
  };
  const files = (...list: FileChange[]) => set({ files: list });

  beforeEach(() => {
    api = new FakeGit();
    api.add(workspace('w1'), [repo('a'), repo('b')]);
    api.saved = { workspaces: { w1: { tabs: ['a', 'b'], active: 'a' } } };
    api.logs.set('', history(5));
    api.refs = [REF, 'refs/heads/develop', 'refs/remotes/origin/develop', 'refs/remotes/origin/feature/x', 'refs/remotes/origin/di-altri'];
    api.branchList = [branch('feature/x', { sha: sha(5), missing: 4 }), branch('develop', { missing: 0, worktree: '/altrove/core' })];
    api.statusBy.set('w1', []);
    set();
    // Il finto git sposta i file come quello vero.
    api.effect = (_repo, operation) => {
      const all = api.statusBy.get('w1')![0]!.files;
      if (operation.op === 'stage') files(...all.map((f) => (operation.paths.includes(f.path) && f.worktree !== '.' ? { ...f, index: f.index === '?' ? 'A' : 'M', worktree: '.' } : f)));
      if (operation.op === 'unstage') files(...all.map((f) => (operation.paths.includes(f.path) ? { path: f.path, index: '.', worktree: 'M' } : f)));
      if (operation.op === 'commit') { files(...all.filter((f) => f.index === '.' || f.index === '?' || f.worktree !== '.')); set({ head: sha(6), ahead: 1 }); }
    };
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(640);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  });
  afterEach(() => { cleanup(); sessionStorage.clear(); });

  const open = async (quiet = 0) => { page = await render(Shell, api, [{ provide: QUIET_MS, useValue: quiet }]); await page.settle(); await page.settle(); };
  /** Senza modifiche la tab si apre sui dettagli del commit. */
  const openChanges = async () => { await open(); await page.click(page.all('aside app-segments input')[0]!); };
  const until = (check: () => void) => vi.waitFor(async () => { await page.settle(); check(); }, 5_000);
  /** Le operazioni arrivate. Di ogni file che entra o esce dallo stage si controlla che sia detto com'era, e qui non si ripete. */
  const asked = (): Operation[] => api.operations.map(({ operation }) => {
    if (operation.op !== 'stage' && operation.op !== 'unstage') return operation;
    const { seen = [], ...rest } = operation;
    expect(seen.flatMap((f) => [f.path, ...(f.old === undefined ? [] : [f.old])])).toEqual(operation.paths);
    for (const { digest, mark } of seen) expect([digest, mark].filter(Boolean).length).toBe(1);
    return rest;
  });
  const seen = (n: number) => { const { operation } = api.operations[n]!; return 'seen' in operation ? operation.seen : undefined; };
  /** Qualcun altro cambia il repository. */
  const changed = async () => { api.emit({ type: 'changed', repo: 'a', what: 'index' }); await new Promise((ok) => setTimeout(ok, 200)); await page.settle(); };
  const idle = () => until(() => expect(page.all('app-repo-tab [aria-busy=true], app-changes .going').length).toBe(0));

  const list = (title: string) => page.all('app-changes app-file-list .scroller').find((l) => l.getAttribute('aria-label') === title);
  const names = (title: string) => [...list(title)?.querySelectorAll('.name') ?? []].map(textOf);
  const row = (title: string, name: string) => [...list(title)!.querySelectorAll<HTMLElement>('[role=option]')].find((r) => textOf(r.querySelector('.name')) === name)!;
  const chosen = (title: string) => [...list(title)!.querySelectorAll('[aria-selected=true] .name')].map(textOf);
  const field = () => page.all('app-commit-form textarea')[0] as HTMLTextAreaElement;
  const write = (text: string) => page.type('app-commit-form textarea', text);
  const commitButton = () => page.all('app-commit-form .primary')[0]!;
  const enabled = (button: HTMLElement) => !button.hasAttribute('disabled') && button.getAttribute('aria-disabled') !== 'true';
  const amend = () => page.all('app-commit-form input[type=checkbox]')[0] as HTMLInputElement;
  const top = (name: string) => page.byText('app-repo-actions button', name);
  const said = (where: string) => textOf(page.all(`${where} app-job-output`)[0]);
  const dialog = () => page.all('[role=dialog]').at(-1)!;

  describe('modifiche', () => {
    it('un file modificato sia in stage sia fuori compare in entrambi gli elenchi', async () => {
      files({ path: 'a.ts', index: 'M', worktree: 'M' }, M('b.ts'));
      await open();
      expect([names('Non in stage'), names('In stage')]).toEqual([['a.ts', 'b.ts'], ['a.ts']]);
    });

    it('mettere in stage molti file uno dopo l\'altro con la sola tastiera: la scelta passa al successivo', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'));
      await open();
      const unstaged = list('Non in stage')!;
      unstaged.focus();
      for (const name of ['a.ts', 'b.ts', 'c.ts']) {
        expect(chosen('Non in stage')).toEqual([name]);
        await page.key(list('Non in stage')!, { key: ' ' });
        await idle();
      }
      expect(asked()).toEqual(['a.ts', 'b.ts', 'c.ts'].map((path) => ({ op: 'stage', paths: [path] })));
      expect([names('Non in stage'), names('In stage')]).toEqual([[], ['a.ts', 'b.ts', 'c.ts']]);
      // Un altro Spazio non toglie dallo stage ciò che vi si è appena messo.
      expect(document.activeElement).toBe(list('Non in stage'));
      await page.key(document.activeElement!, { key: ' ' });
      expect(asked().length).toBe(3);
    });

    it('Spazio premuto mentre il file prima sta ancora entrando in stage vale per il successivo; un clic no, e dopo un errore nemmeno', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'), M('d.ts'));
      await open();
      list('Non in stage')!.focus();
      let release = api.hold('end:stage');
      for (let n = 0; n < 3; n++) await page.key(list('Non in stage')!, { key: ' ' });
      expect(asked().length).toBe(1);
      release();
      await until(() => expect(asked()).toEqual(['a.ts', 'b.ts', 'c.ts'].map((path) => ({ op: 'stage', paths: [path] }))));
      await idle();
      expect(names('Non in stage')).toEqual(['d.ts']);
      files(M('a.ts'), M('b.ts'), M('c.ts'));
      await page.store.refresh(['a']);
      await page.settle();
      release = api.hold('end:stage');
      api.ends.set('stage', { ok: false, code: 'locked', message: 'Un altro processo git' });
      await page.key(list('Non in stage')!, { key: ' ' });
      await page.key(list('Non in stage')!, { key: ' ' });
      row('Non in stage', 'b.ts').querySelector('button')!.click();
      release();
      await idle();
      await page.settle();
      expect(asked().length).toBe(4);
    });

    it('con Maiusc e Cmd si scelgono più file, e si mettono in stage solo quelli', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'), M('d.ts'), M('e.ts'));
      await open();
      const click = async (name: string, more: MouseEventInit = {}) => { row('Non in stage', name).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, ...more })); await page.settle(); };
      await click('b.ts');
      await click('d.ts', { shiftKey: true });
      expect(chosen('Non in stage')).toEqual(['b.ts', 'c.ts', 'd.ts']);
      await click('c.ts', { metaKey: true });
      expect(chosen('Non in stage')).toEqual(['b.ts', 'd.ts']);
      expect(textOf(page.byText('app-changes h2 button', 'Metti in stage 2 file'))).toBeTruthy();
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      expect(asked()).toEqual([{ op: 'stage', paths: ['b.ts', 'd.ts'] }]);
      expect(names('Non in stage')).toEqual(['a.ts', 'c.ts', 'e.ts']);
    });

    it('Maiusc+freccia allarga la scelta, Cmd+A prende tutto l\'elenco', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'));
      await open();
      await page.key(list('Non in stage')!, { key: 'ArrowDown', shiftKey: true });
      expect(chosen('Non in stage')).toEqual(['a.ts', 'b.ts']);
      await page.key(list('Non in stage')!, { key: 'ArrowUp', shiftKey: true });
      expect(chosen('Non in stage')).toEqual(['a.ts']);
      await page.key(list('Non in stage')!, { key: 'a', metaKey: true });
      expect(chosen('Non in stage')).toEqual(['a.ts', 'b.ts', 'c.ts']);
    });

    it('un clic sul pulsante di una riga vale se lì c\'è lo stesso file da almeno 300 ms, per quanti clic si facciano', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'));
      await open(500);
      await new Promise((ok) => setTimeout(ok, 320));
      const press = (name: string, detail: number) => { const b = row('Non in stage', name).querySelector('button')!; b.dispatchEvent(dated(new MouseEvent('click', { bubbles: true, detail }))); return page.settle(); };
      await press('a.ts', 1);
      await idle();
      // Il secondo clic di un doppio clic cade sulla riga che ha preso il posto di quella appena tolta.
      await press('b.ts', 2);
      expect(asked()).toEqual([{ op: 'stage', paths: ['a.ts'] }]);
      await new Promise((ok) => setTimeout(ok, 320));
      await press('b.ts', 3);
      await idle();
      expect(asked().length).toBe(2);
    });

    it('i clic su righe ferme non si perdono mentre il file prima sta ancora entrando in stage', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'), M('d.ts'));
      await open();
      const release = api.hold('end:stage');
      const press = (name: string) => { row('Non in stage', name).querySelector('button')!.click(); return page.settle(); };
      await press('d.ts');
      await press('d.ts');
      await press('c.ts');
      await press('b.ts');
      expect(asked()).toEqual([{ op: 'stage', paths: ['d.ts'] }]);
      release();
      await until(() => expect(asked()).toEqual([{ op: 'stage', paths: ['d.ts'] }, { op: 'stage', paths: ['c.ts', 'b.ts'] }]));
      await idle();
      expect(names('Non in stage')).toEqual(['a.ts']);
    });

    it('un file in stage come eliminato ma ancora sul disco ha una riga per lato, ognuna con il suo segno', async () => {
      files({ path: '.env', index: 'D', worktree: '.', mark: 'w1 0:0' }, { path: '.env', index: '?', worktree: '?', mark: 'w1 ' }, M('a.ts'));
      await open();
      expect([names('Non in stage'), names('In stage')]).toEqual([['.env', 'a.ts'], ['.env']]);
      api.hold('diff:.env');
      await page.click(row('Non in stage', 'a.ts'));
      await page.click(page.byText('app-changes h2 button', 'Togli tutti'));
      expect(seen(0)).toEqual([{ path: '.env', mark: 'w1 0:0' }]);
    });

    it('"Tutti in stage" manda solo i file che si vedono: mai quelli in conflitto, né un repository annidato', async () => {
      files(M('a.ts'), NEW('nuovo.ts'), NEW('agenti/lavoro/'), { path: 'conflitto.ts', index: 'U', worktree: 'U' });
      await open();
      await page.click(page.byText('app-changes h2 button', 'Tutti in stage'));
      await idle();
      expect(asked()).toEqual([{ op: 'stage', paths: ['a.ts', 'nuovo.ts'] }]);
      expect([names('In conflitto'), names('Non in stage')]).toEqual([['conflitto.ts'], ['lavoro/']]);
      await page.key(list('In conflitto')!, { key: ' ' });
      await page.click(row('Non in stage', 'lavoro/'));
      await page.key(list('Non in stage')!, { key: ' ' });
      expect(asked().length).toBe(1);
    });

    it('togliere dallo stage una rinomina toglie tutti e due i nomi', async () => {
      files({ path: 'nuovo.ts', old: 'vecchio.ts', index: 'R', worktree: '.' });
      await open();
      await page.click(page.byText('app-changes h2 button', 'Togli tutti'));
      expect(asked()).toEqual([{ op: 'unstage', paths: ['nuovo.ts', 'vecchio.ts'] }]);
    });

    it('un cambiamento fatto da altri non tocca la scelta, il messaggio e il fuoco; se il file scelto sparisce si passa al vicino', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'));
      await open();
      await page.click(row('Non in stage', 'b.ts'));
      await write('feat: in corso');
      field().focus();
      files(M('0.ts'), M('a.ts'), M('b.ts'), M('c.ts'), S('z.ts'));
      await changed();
      expect([chosen('Non in stage'), field().value, document.activeElement]).toEqual([['b.ts'], 'feat: in corso', field()]);
      files(M('0.ts'), M('a.ts'), M('c.ts'), S('z.ts'));
      await changed();
      expect([chosen('Non in stage'), field().value]).toEqual([['c.ts'], 'feat: in corso']);
    });

    it('se lo stage non riesce si dice lì, e il file resta dov\'era', async () => {
      files(M('a.ts'));
      api.ends.set('stage', { ok: false, code: 'locked', message: 'Un altro processo git sta usando il repository: attendi che finisca e riprova' });
      await open();
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      expect(said('app-changes')).toContain('Un altro programma sta usando questo repository');
      expect(names('Non in stage')).toEqual(['a.ts']);
      api.ends.clear();
      // Riprova manda i file come si vedono adesso, non come la prima volta.
      api.works.set('a.ts', 'w2');
      api.diffs.set('a.ts', diffOf('+nuovo'));
      await changed();
      await page.click(page.byText('app-changes app-job-output button', 'Riprova'));
      await idle();
      expect([seen(0), seen(1)]).toEqual([[{ path: 'a.ts', digest: '+contenuto di a.ts' }], [{ path: 'a.ts', digest: '+nuovo' }]]);
      expect([names('In stage'), page.all('app-changes app-job-output').length]).toEqual([['a.ts'], 0]);
    });
  });

  describe('in stage va solo ciò che si è visto', () => {
    const inView = () => textOf(page.all('app-diff-view code')[0]);
    const enter = async () => { page.all('aside')[0]!.dispatchEvent(new PointerEvent('pointerenter')); await page.settle(); await page.settle(); };

    it('del file aperto si manda l\'impronta di ciò che si vede, degli altri il segno che ne dava l\'elenco', async () => {
      files({ path: 'a.ts', index: 'M', worktree: 'M' }, M('b.ts'), NEW('c.ts'));
      api.works.set('b.ts', 'w7');
      await open();
      await page.click(page.byText('app-changes h2 button', 'Tutti in stage'));
      await idle();
      expect(seen(0)).toEqual([{ path: 'a.ts', digest: '+contenuto di a.ts' }, { path: 'b.ts', mark: 'w7 .' }, { path: 'c.ts', mark: 'w1 ?' }]);
      expect(asked().length).toBe(1);
    });

    it('se si guarda il lato in stage, o le differenze non sono arrivate, vale il segno', async () => {
      files({ path: 'a.ts', index: 'M', worktree: 'M' }, M('b.ts'));
      await open();
      await page.click(row('In stage', 'a.ts'));
      row('Non in stage', 'a.ts').querySelector('button')!.click();
      await idle();
      api.hold('diff:b.ts');
      await page.click(row('Non in stage', 'b.ts'));
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      expect([seen(0), seen(1)]).toEqual([[{ path: 'a.ts', mark: 'w1 M' }], [{ path: 'b.ts', mark: 'w1 .' }]]);
      expect(asked().length).toBe(2);
    });

    it('i file rifiutati si leggono per nome, e le differenze si rileggono', async () => {
      files(M('a.ts'), M('b.ts'));
      api.ends.set('stage', { ok: true, check: true, files: ['a.ts'], message: 'File messo in stage, 1 no. È cambiato dopo che l\'hai visto: controllalo e riprova' });
      await open();
      api.effect = () => {};
      api.diffs.set('a.ts', diffOf('+testo di un agente'));
      await page.click(page.byText('app-changes h2 button', 'Tutti in stage'));
      await idle();
      expect(said('app-changes')).toMatch(/File messo in stage, 1 no .*È cambiato dopo che l'hai visto/);
      expect([page.all('app-changes app-job-output li').map(textOf), inView()]).toEqual([['a.ts'], 'testo di un agente']);
    });

    it('se il file aperto cambia lo si rilegge quando il puntatore entra nel riquadro, e ogni 5 secondi; se è uguale non si rilegge nulla', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        files(M('a.ts'));
        await open();
        await enter();
        const reads = () => [api.count('file'), api.statusReads.length];
        const [asks, status] = reads();
        expect(asks).toBe(1);
        api.works.set('a.ts', 'w2');
        api.diffs.set('a.ts', diffOf('+di un agente'));
        await enter();
        await until(() => expect(inView()).toBe('di un agente'));
        expect(reads()).toEqual([asks! + 1, status! + 1]);
        api.works.set('a.ts', 'w3');
        api.diffs.set('a.ts', diffOf('+ancora'));
        vi.advanceTimersByTime(5_000);
        await until(() => expect(inView()).toBe('ancora'));
        const before = reads();
        const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        vi.advanceTimersByTime(10_000);
        await page.settle();
        expect(reads()).toEqual(before);
        hidden.mockRestore();
        await page.click(page.all('aside app-segments input')[1]!);
        vi.advanceTimersByTime(10_000);
        await page.settle();
        expect(reads()).toEqual(before);
      } finally { vi.useRealTimers(); }
    });

    it('anche tornando alla finestra', async () => {
      files(M('a.ts'));
      await open();
      api.diffs.set('a.ts', diffOf('+di un agente'));
      window.dispatchEvent(new Event('focus'));
      await until(() => expect(inView()).toBe('di un agente'));
    });

    it('freccia e Spazio nello stesso istante valgono per il file nuovo', async () => {
      files(M('a.ts'), M('b.ts'));
      await open();
      const press = (key: string) => list('Non in stage')!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      list('Non in stage')!.focus();
      press('ArrowDown');
      press(' ');
      await idle();
      expect(asked()).toEqual([{ op: 'stage', paths: ['b.ts'] }]);
    });

    it('appena l\'elenco o lo stage cambiano per mano di altri, Spazio e Commit aspettano un momento; dopo le proprie azioni no', async () => {
      files(M('a.ts'), M('b.ts'), M('c.ts'), M('d.ts'), S('z.ts'));
      await open(700);
      await write('feat: uno');
      list('Non in stage')!.focus();
      files(M('b.ts'), M('c.ts'), M('d.ts'), S('y.ts'), S('z.ts'));
      await changed();
      await page.key(list('Non in stage')!, { key: ' ' });
      await page.click(commitButton());
      expect(asked()).toEqual([]);
      await new Promise((ok) => setTimeout(ok, 750));
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      await page.click(commitButton());
      await idle();
      expect(asked().map((o) => o.op)).toEqual(['stage', 'stage', 'commit']);
    });
  });

  describe('blocchi', () => {
    const press = (n = 0) => page.click(page.all('app-diff-view .hunk button')[n]!);

    it('un blocco va in stage con l\'impronta di ciò che si vede; da stage si toglie', async () => {
      files(M('a.ts'), S('b.ts'));
      api.diffs.set('a.ts', { ...diffOf('+uno'), digest: 'd1', hunks: [{ header: '@@ -1 +1 @@', lines: ['+uno'] }, { header: '@@ -9 +9 @@', lines: ['+due'] }] });
      await open();
      expect(page.all('app-diff-view .hunk button').map(textOf)).toEqual(['Metti in stage il blocco', 'Metti in stage il blocco']);
      await press(1);
      await idle();
      await page.click(row('In stage', 'b.ts'));
      expect(page.all('app-diff-view .hunk button').map(textOf)).toEqual(['Togli il blocco dallo stage']);
      await press();
      expect(asked()).toEqual([{ op: 'hunk', path: 'a.ts', staged: false, hunk: 1, digest: 'd1' }, { op: 'hunk', path: 'b.ts', staged: true, hunk: 0, digest: '+contenuto di b.ts' }]);
    });

    it('mentre le differenze si rileggono il pulsante è fermo', async () => {
      files(M('a.ts'));
      await open();
      const release = api.hold('diff:a.ts');
      api.emit({ type: 'changed', repo: 'a', what: 'index' });
      await new Promise((ok) => setTimeout(ok, 200));
      await page.settle();
      await press();
      expect([asked(), enabled(page.all('app-diff-view .hunk button')[0]!)]).toEqual([[], false]);
      release();
      await page.settle();
      expect(enabled(page.all('app-diff-view .hunk button')[0]!)).toBe(true);
    });

    it('"stale" rilegge le differenze e lo dice, senza applicare altro', async () => {
      files(M('a.ts'));
      await open();
      api.ends.set('hunk', { ok: false, code: 'stale', message: 'Il file è cambiato nel frattempo' });
      api.diffs.set('a.ts', diffOf('+cambiato da un agente'));
      await press();
      await idle();
      expect([asked().length, textOf(page.all('app-diff-view code')[0])]).toEqual([1, 'cambiato da un agente']);
      expect(said('app-file-diff')).toContain('il file è cambiato nel frattempo');
      expect(page.all('app-file-diff app-job-output button').map((b) => b.textContent!.trim())).not.toContain('Riprova');
    });

    it('con hunkable false i pulsanti dei blocchi non ci sono e si legge che il file si mette in stage solo per intero', async () => {
      files(M('a.ts'), { path: 'nuovo.ts', old: 'vecchio.ts', index: 'R', worktree: '.' });
      api.diffs.set('a.ts', { ...diffOf('+uno'), hunkable: false });
      await open();
      expect([page.all('app-diff-view .hunk button').length, textOf(page.all('app-diff-view .strip')[0])]).toEqual([0, expect.stringContaining('solo per intero')]);
      // Anche di una rinomina: l'impronta dei due nomi insieme non è quella che userebbe il server.
      await page.click(row('In stage', 'nuovo.ts'));
      expect([page.all('app-diff-view .hunk button').length, textOf(page.all('app-diff-view .strip')[0])]).toEqual([0, expect.stringContaining('solo per intero')]);
    });
  });

  describe('commit', () => {
    it('Commit è disattivato senza messaggio o senza file in stage; con amend basta il messaggio', async () => {
      files(M('a.ts'));
      await open();
      await write('feat: uno');
      expect([enabled(commitButton()), commitButton().getAttribute('aria-describedby')]).toEqual([false, expect.any(String)]);
      await page.click(commitButton());
      expect(asked()).toEqual([]);
      await page.key(list('Non in stage')!, { key: ' ' });
      await idle();
      expect([enabled(commitButton()), textOf(commitButton())]).toEqual([true, 'Commit di 1 file']);
      await write('  \n ');
      expect(enabled(commitButton())).toBe(false);
      files(M('b.ts'));
      await page.store.refresh(['a']);
      await page.click(amend());
      await until(() => expect([field().value, enabled(commitButton())]).toEqual(['commit 5', true]));
    });

    it('il commit porta con sé ciò che si vedeva: branch, ultimo commit e contenuto dello stage', async () => {
      files(S('a.ts'), M('b.ts'));
      await open();
      await write('feat: uno\n\ncorpo');
      await page.key(field(), { key: 'Enter', metaKey: true });
      await idle();
      expect(asked()).toEqual([{ op: 'commit', message: 'feat: uno\n\ncorpo', amend: false, seen: { head: sha(5), branch: 'feature/x', pending: null, staged: 'Ma.ts' } }]);
      expect([field().value, names('In stage'), names('Non in stage')]).toEqual(['', [], ['b.ts']]);
      expect(textOf(page.all('app-repo-tab .spoken')[0])).toContain('Fatto');
    });

    it('Ctrl+Invio tenuto premuto, o un testo in composizione, non fanno commit in più', async () => {
      files(S('a.ts'));
      await open();
      await write('feat: uno');
      await page.key(field(), { key: 'Enter', ctrlKey: true, repeat: true });
      await page.key(field(), { key: 'Enter', ctrlKey: true, isComposing: true });
      await page.key(field(), { key: 'Enter' });
      expect(asked()).toEqual([]);
    });

    it('attivando amend il messaggio dell\'ultimo commit viene proposto; disattivandolo torna la bozza', async () => {
      files(S('a.ts'));
      api.details.set(sha(5), { body: 'commit 5\n\nil suo corpo' });
      await open();
      await write('feat: bozza');
      await page.click(amend());
      await until(() => expect(field().value).toBe('commit 5\n\nil suo corpo'));
      // Guardata e lasciata com'era, la correzione non resta tra le bozze.
      await page.click(amend());
      expect(TestBed.inject(Drafts).of('a')).toMatchObject({ text: 'feat: bozza', amend: null });
      await page.click(amend());
      await until(() => expect(field().value).toBe('commit 5\n\nil suo corpo'));
      expect(textOf(commitButton())).toBe('Correggi il commit e aggiungi 1 file');
      await write('commit 5, corretto');
      await page.click(amend());
      expect(field().value).toBe('feat: bozza');
      // Il testo della correzione non si perde se la si riprende.
      await page.click(amend());
      expect(field().value).toBe('commit 5, corretto');
      await page.click(commitButton());
      await idle();
      expect(asked()).toEqual([expect.objectContaining({ op: 'commit', message: 'commit 5, corretto', amend: true, seen: expect.objectContaining({ head: sha(5) }) })]);
      expect([field().value, amend().checked]).toEqual(['feat: bozza', false]);
    });

    it('se l\'ultimo commit cambia mentre lo si corregge, non si corregge quello di un altro', async () => {
      await openChanges();
      await page.click(amend());
      await until(() => expect(field().value).toBe('commit 5'));
      await write('commit 5, corretto');
      api.logs.set('', [commit(6, { subject: 'di un agente', refs: ['HEAD', REF] }), ...history(5)]);
      api.version = 'v2';
      set({ head: sha(6) });
      await page.store.refresh(['a']);
      await until(() => expect(textOf(page.all('app-commit-form')[0])).toContain('L’ultimo commit è cambiato'));
      expect([field().value, enabled(commitButton())]).toEqual(['commit 5, corretto', false]);
      await page.click(page.byText('app-commit-form button', 'Correggi quello nuovo'));
      expect([field().value, enabled(commitButton())]).toEqual(['commit 5, corretto', true]);
    });

    it('della propria correzione non si dice che l\'ultimo commit è cambiato', async () => {
      await openChanges();
      await page.click(amend());
      await until(() => expect(field().value).toBe('commit 5'));
      await write('commit 5, corretto');
      const release = api.hold('end:commit');
      api.effect = () => {};
      await page.click(commitButton());
      // Il commit c'è già, ma un hook successivo è ancora in corso.
      set({ head: sha(6) });
      await page.store.refresh(['a']);
      await page.settle();
      expect(textOf(page.all('app-commit-form')[0])).not.toContain('è cambiato');
      release();
      await idle();
      expect([field().value, textOf(page.all('app-commit-form')[0]).includes('è cambiato')]).toEqual(['', false]);
    });

    describe('il branch è cambiato sotto la tab', () => {
      const away = async (name: string | null) => { set({ branch: name, upstream: name && `origin/${name}` }); await page.store.refresh(['a']); await page.settle(); };
      const form = () => textOf(page.all('app-commit-form')[0]);

      it('accanto al pulsante si leggono tutti e due, il pulsante dice dove, e la prima volta si conferma', async () => {
        files(S('a.ts'), S('b.ts'));
        await open();
        await write('feat: per x');
        expect(textOf(commitButton())).toBe('Commit di 2 file');
        await away('altro');
        expect([form(), textOf(commitButton())]).toEqual([expect.stringMatching(/cominciato questo messaggio su feature\/x.*altro/), 'Commit di 2 file su altro']);
        await page.click(commitButton());
        expect([asked(), textOf(dialog())]).toEqual([[], expect.stringMatching(/altro.*feature\/x/)]);
        await page.click(page.byText('[role=dialog] button', 'Annulla'));
        expect([asked(), field().value]).toEqual([[], 'feat: per x']);
        await page.click(commitButton());
        api.ends.set('commit', { ok: false, code: 'failed', message: 'No' });
        await page.click(page.byText('[role=dialog] button', 'su altro'));
        await idle();
        expect(asked()).toEqual([expect.objectContaining({ op: 'commit', seen: expect.objectContaining({ branch: 'altro' }) })]);
        // Confermato una volta, non lo si chiede più.
        expect([form().includes('feature/x'), textOf(commitButton())]).toEqual([false, 'Commit di 2 file']);
        await page.click(commitButton());
        await idle();
        expect(asked().length).toBe(2);
      });

      it('tornando al branch di prima l\'avviso se ne va; un messaggio cominciato dopo è del branch nuovo; resta dopo un riavvio', async () => {
        files(S('a.ts'));
        await open();
        await write('feat: per x');
        await away('altro');
        await away('feature/x');
        expect(form()).not.toContain('cominciato');
        await away('altro');
        await write('');
        await write('feat: per altro');
        expect(form()).not.toContain('cominciato');
        await until(() => expect(api.saved['drafts']).toMatchObject({ a: expect.anything() }));
        expect(Object.values((api.saved['drafts'] as Record<string, object>)['a']!)).toEqual([expect.objectContaining({ text: 'feat: per altro', branch: 'altro' })]);
      });

      it('creando o scegliendo un branch da qui la bozza lo segue, senza avvisi né conferme', async () => {
        files(S('a.ts'));
        await open();
        await write('feat: per il nuovo');
        const follow = api.effect;
        api.effect = (repo, operation) => { if (operation.op === 'createBranch') set({ branch: operation.name, upstream: null }); else if (operation.op === 'switch') set({ branch: 'di-altri', upstream: 'origin/di-altri' }); else follow(repo, operation); };
        await page.click(top('Nuovo branch'));
        await page.type('[role=dialog] input', 'feature/S3-9');
        await page.click(page.byText('[role=dialog] button', 'Crea'));
        await idle();
        await until(() => expect(page.all('[role=dialog]').length).toBe(0));
        expect([form().includes('cominciato'), textOf(commitButton())]).toEqual([false, 'Commit di 1 file']);
        TestBed.inject(Ops).start('w1', 'a', { op: 'switch', ref: 'refs/remotes/origin/di-altri' }, 'top');
        await idle();
        expect([form().includes('cominciato'), TestBed.inject(Drafts).of('a').branch]).toEqual([false, 'di-altri']);
        // Uno che non si è cambiato da qui si dice ancora.
        await away('altro');
        expect(form()).toContain('su di-altri');
        // E creandone un altro l'avviso non sparisce da solo: quel messaggio non era per il branch di adesso.
        TestBed.inject(Ops).start('w1', 'a', { op: 'createBranch', name: 'ancora', from: 'refs/heads/altro' }, 'top');
        await idle();
        expect(form()).toContain('su di-altri');
      });

      it('con HEAD staccato si dice che il commit non sta su nessun branch, e si conferma', async () => {
        files(S('a.ts'));
        set({ branch: null, upstream: null });
        await open();
        await write('feat: nel nulla');
        expect([form(), textOf(commitButton())]).toEqual([expect.stringMatching(/nessun branch/), 'Commit di 1 file senza branch']);
        await page.click(commitButton());
        expect(asked()).toEqual([]);
        await page.click(page.byText('[role=dialog] button', 'senza branch'));
        await idle();
        expect(asked()).toEqual([expect.objectContaining({ op: 'commit', seen: expect.objectContaining({ branch: null }) })]);
        // La conferma valeva per quel punto: da un altro commit si chiede di nuovo.
        files(S('b.ts'));
        await away(null);
        await write('feat: ancora');
        await page.click(commitButton());
        expect([asked().length, page.all('[role=dialog]').length]).toEqual([1, 1]);
      });
    });

    it('la bozza del messaggio sopravvive al cambio di tab', async () => {
      await openChanges();
      await write('feat: di a');
      page.store.activate('b');
      await page.settle();
      await page.click(page.all('aside app-segments input')[0]!);
      expect(field().value).toBe('');
      await write('feat: di b');
      page.store.activate('a');
      await page.settle();
      expect(field().value).toBe('feat: di a');
    });

    it('se il commit fallisce il messaggio resta', async () => {
      files(S('a.ts'));
      api.ends.set('commit', { ok: false, code: 'failed', message: 'Il commit non è riuscito', output: 'manca un <b>test</b>\n' });
      await open();
      await write('feat: uno');
      await page.click(commitButton());
      await idle();
      expect([field().value, names('In stage')]).toEqual(['feat: uno', ['a.ts']]);
      expect(said('app-changes')).toContain('Commit non riuscito');
      expect(textOf(page.all('app-changes pre')[0])).toBe('manca un <b>test</b>');
      expect(page.all('app-changes pre b').length).toBe(0);
      // Si riprova dal pulsante, che registra ciò che si vede: l'avviso non ripete il commit di prima.
      expect([said('app-changes').includes('qui sotto'), page.all('app-changes app-job-output button').some((b) => b.textContent!.includes('Riprova'))]).toEqual([true, false]);
    });

    it('durante un commit lungo si vede l\'output e il resto della tab si usa; i pulsanti dicono perché sono fermi', async () => {
      files(S('a.ts'), M('b.ts'));
      api.ends.set('commit', { output: 'lint: 12 file\n' });
      const release = api.hold('end:commit');
      await open();
      await write('feat: uno');
      await page.click(commitButton());
      await until(() => expect(textOf(page.all('app-changes pre')[0])).toBe('lint: 12 file'));
      expect(commitButton().getAttribute('aria-busy')).toBe('true');
      expect(field().readOnly).toBe(true);
      expect([enabled(top('Fetch')), textOf(page.all(`#${top('Fetch').getAttribute('aria-describedby')}`)[0])]).toEqual([false, expect.stringContaining('Commit')]);
      await page.click(top('Fetch'));
      await page.key(list('Non in stage')!, { key: ' ' });
      await page.click(commitButton());
      expect(asked().length).toBe(1);
      await page.click(page.byText('app-graph [role=option]', 'commit 3'));
      await until(() => expect(textOf(page.all('app-commit-detail h2')[0])).toBe('commit 3'));
      // In un'altra tab lo si vede nella barra in basso, che riporta qui.
      page.store.activate('b');
      await page.settle();
      const entry = page.byText('app-status-bar button', 'Commit');
      expect(textOf(entry)).toContain('Commit di a');
      release();
      await until(() => expect(page.byText('app-status-bar button', 'a: Fatto')).toBeTruthy());
      await page.click(page.byText('app-status-bar button', 'a: Fatto'));
      expect(page.store.activeTab()).toBe('a');
      await until(() => expect(page.all('app-status-bar .run').length).toBe(0));
    }, 20_000);

    it('Interrompi chiama cancel con il job giusto', async () => {
      files(S('a.ts'));
      api.hold('end:commit');
      const cancel = vi.spyOn(api, 'cancel');
      await open();
      await write('feat: uno');
      await page.click(commitButton());
      await until(() => expect(page.byText('app-changes button', 'Interrompi')).toBeTruthy());
      await page.click(page.byText('app-changes button', 'Interrompi'));
      await idle();
      expect([cancel.mock.calls, field().value]).toEqual([[['op-1']], 'feat: uno']);
      expect(said('app-changes')).toContain('Commit interrotto');
    });

    it('se un hook ci mette a finire lo si dice, e dopo 3 secondi si può fermare subito, sapendo che cosa comporta', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        files(S('a.ts'));
        api.hold('end:commit');
        api.stubborn.add('commit');
        const cancel = vi.spyOn(api, 'cancel');
        await open();
        await write('feat: uno');
        await page.click(commitButton());
        await until(() => expect(page.byText('app-changes button', 'Interrompi')).toBeTruthy());
        const stop = () => page.all('app-changes app-job-output button').find((b) => b.textContent!.includes('Ferma subito'));
        await page.click(page.byText('app-changes button', 'Interrompi'));
        await until(() => expect(said('app-changes')).toContain('Interruzione in corso: l’hook sta finendo'));
        expect(stop()).toBeUndefined();
        vi.advanceTimersByTime(4_000);
        await page.settle();
        await page.click(stop()!);
        expect(cancel.mock.calls).toEqual([['op-1']]);
        expect(textOf(dialog())).toMatch(/modifiche non in stage.*git stash list/);
        await page.click(page.byText('[role=dialog] button', 'Ferma subito'));
        await until(() => expect(said('app-changes')).toContain('Commit interrotto'));
        expect(cancel.mock.calls).toEqual([['op-1'], ['op-1', true]]);
      } finally { vi.useRealTimers(); }
    });

    it('se un\'interruzione ha perso per strada delle modifiche si leggono quali, e dove cercarle', async () => {
      files(S('a.ts'));
      api.ends.set('commit', { ok: false, code: 'cancelled', files: ['b.ts'], message: 'Operazione annullata. Attenzione, una modifica non in stage non è più nella cartella: forse un hook l\'aveva messa da parte. Cercala con git stash list prima di fare altro' });
      await open();
      await write('feat: uno');
      await page.click(commitButton());
      await idle();
      expect(said('app-changes')).toMatch(/Commit interrotto.*non è più nella cartella.*git stash list.*b\.ts/);
      expect(page.all('app-changes app-job-output .bad').length).toBe(1);
    });

    it('di un commit già sul remoto si dice, prima, che servirà un push forzato', async () => {
      await openChanges();
      await page.click(amend());
      await until(() => expect(textOf(page.all('app-commit-form')[0])).toMatch(/già su origin\/feature\/x.*push forzato/));
      set({ branch: 'develop', upstream: 'origin/develop' });
      await page.store.refresh(['a']);
      await until(() => expect(textOf(page.all('app-commit-form')[0])).toMatch(/push forzato non è permesso/));
      set({ ahead: 1 });
      await page.store.refresh(['a']);
      await until(() => expect(textOf(page.all('app-commit-form')[0])).not.toMatch(/push forzato/));
    });

    it('il contatore segue la prima riga, e oltre 72 avvisa senza impedire', async () => {
      files(S('a.ts'));
      await open();
      await write(`${'x'.repeat(44)}\n\n${'y'.repeat(100)}`);
      expect(textOf(page.all('app-commit-form .counter')[0])).toContain('44 / 72');
      await write('x'.repeat(80));
      expect([textOf(page.all('app-commit-form .counter')[0]), page.all('app-commit-form .counter.long').length, enabled(commitButton())]).toEqual([expect.stringContaining('80 / 72'), 1, true]);
    });
  });

  describe('remoto', () => {
    const ready = (over: Partial<RepoStatus>, ...branches: Parameters<typeof branch>[1][]) => { set(over); if (branches[0]) api.branchList = [branch(over.branch ?? 'feature/x', { sha: sha(5), ...branches[0] })]; };

    it('Push manda il commit e la destinazione che si vedono', async () => {
      ready({ ahead: 2 });
      await open();
      expect(textOf(top('Push'))).toBe('Push 2');
      await page.click(top('Push'));
      await idle();
      expect(asked()).toEqual([{ op: 'push', ref: REF, sha: sha(5), destination: 'origin/feature/x', warning: null }]);
      expect(said('.left')).toContain('Fatto');
    });

    it('un push diretto su un branch protetto si conferma, leggendo branch, remoto e commit', async () => {
      ready({ branch: 'develop', upstream: 'origin/develop', ahead: 2 }, { missing: 0 });
      api.replacedBy.set('refs/heads/develop', { sha: sha(5), added: [commit(5), commit(4)], total: { added: 2, replaced: 0 }, destination: 'origin/develop', warning: 'Push diretto su develop' });
      await open();
      await page.click(top('Push'));
      expect(asked()).toEqual([]);
      for (const part of ['Push diretto su develop', 'develop', 'origin', 'commit 5', 'commit 4']) expect(textOf(dialog())).toContain(part);
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      expect(asked()).toEqual([]);
      await page.click(top('Push'));
      await page.click(page.byText('[role=dialog] button', 'Invia 2 commit su origin/develop'));
      await idle();
      expect(asked()).toEqual([{ op: 'push', ref: 'refs/heads/develop', sha: sha(5), destination: 'origin/develop', warning: 'Push diretto su develop' }]);
    });

    it('la conferma di un push diretto ha sempre i suoi commit, o dice che l\'elenco manca', async () => {
      ready({ branch: 'develop', upstream: 'origin/develop', ahead: 2 }, { missing: 0 });
      api.replacedBy.set('refs/heads/develop', { sha: sha(5), added: [commit(5), commit(4)], total: { added: 2, replaced: 0 }, destination: 'origin/develop' });
      const release = api.hold('replaced');
      await open();
      await page.click(top('Push'));
      await page.click(top('Push'));
      expect(page.all('[role=dialog]').length).toBe(0);
      release();
      await until(() => expect(page.all('[role=dialog]').length).toBe(1));
      expect(textOf(dialog())).toContain('commit 5');
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      // Letto di un altro commit: si chiede di nuovo, e se non si riesce lo si dice.
      set({ head: sha(6), ahead: 3 });
      api.errors.set('replaced', new ApiError('Non riesco', 500));
      await page.store.refresh(['a']);
      await page.settle();
      expect(page.all('[role=dialog]').length).toBe(0);
      await page.click(top('Push'));
      await until(() => expect(page.all('[role=dialog]').length).toBe(1));
      expect(textOf(dialog())).toMatch(/elenco dei commit non si riesce a leggere/);
      expect(textOf(dialog())).not.toContain('commit 5');
    });

    it('"Pubblica" crea un branch solo se sul remoto non c\'è; se c\'è già lo dice, con i commit, e invia solo dopo un sì', async () => {
      ready({ upstream: null }, { upstream: null, state: 'unpublished' });
      const warning = 'Mai inviato: il push crea origin/feature/x';
      api.replacedBy.set(REF, { sha: sha(5), remoteSha: null, added: [commit(5)], total: { added: 1, replaced: 0 }, warning });
      await open();
      await until(() => expect(textOf(top('Pubblica'))).toBe('Pubblica 1'));
      await page.click(top('Pubblica'));
      await idle();
      expect(asked()).toEqual([{ op: 'push', ref: REF, sha: sha(5), destination: 'origin/feature/x', warning }]);
      const taken = 'Non segue un branch remoto: il push va su origin/feature/x, che esiste già';
      api.replacedBy.set(REF, { sha: sha(6), remoteSha: sha(9), added: [commit(6)], total: { added: 1, replaced: 2 }, warning: taken });
      set({ head: sha(6) });
      api.branchList = [branch('feature/x', { sha: sha(6), upstream: null, state: 'unpublished' })];
      await page.store.refresh(['a']);
      await until(() => expect(textOf(top('Push'))).toBe('Push 1'));
      await page.click(top('Push'));
      for (const part of [taken, 'commit 6', '2 commit che qui mancano']) expect(textOf(dialog())).toContain(part);
      expect(asked().length).toBe(1);
      await page.click(page.byText('[role=dialog] button', 'Invia 1 commit su origin/feature/x'));
      await idle();
      expect(asked()[1]).toEqual({ op: 'push', ref: REF, sha: sha(6), destination: 'origin/feature/x', warning: taken });
    });

    it('se dopo un commit non si riesce a rileggere il remoto, "Pubblica" non resta spento: si può premere, e prima si chiede', async () => {
      ready({ upstream: null }, { upstream: null, state: 'unpublished' });
      api.replacedBy.set(REF, { sha: sha(5), remoteSha: null, added: [commit(5)], total: { added: 1, replaced: 0 }, warning: 'Mai inviato: il push crea origin/feature/x' });
      await open();
      await until(() => expect(enabled(top('Pubblica'))).toBe(true));
      api.errors.set('replaced', new ApiError('Non riesco', 500));
      set({ head: sha(6) });
      api.branchList = [branch('feature/x', { sha: sha(6), upstream: null, state: 'unpublished' })];
      await page.store.refresh(['a']);
      await until(() => expect(enabled(top('Pubblica'))).toBe(true));
      await page.click(top('Pubblica'));
      await until(() => expect(page.all('[role=dialog]').length).toBe(1));
      expect([asked(), textOf(dialog())]).toEqual([[], expect.stringContaining('non si riesce a leggere')]);
    });

    it('verso un branch remoto con un altro nome si chiede prima, con i commit', async () => {
      ready({ ahead: 1, upstream: 'origin/feature/vecchio' }, { ahead: 1, upstream: 'refs/remotes/origin/feature/vecchio' });
      const warning = 'Il push va su origin/feature/vecchio, che ha un nome diverso';
      api.replacedBy.set(REF, { sha: sha(5), added: [commit(5)], total: { added: 1, replaced: 0 }, destination: 'origin/feature/vecchio', warning });
      await open();
      await page.click(top('Push'));
      await until(() => expect(page.all('[role=dialog]').length).toBe(1));
      expect([asked(), textOf(dialog())]).toEqual([[], expect.stringMatching(/ha un nome diverso.*commit 5/)]);
      await page.click(page.byText('[role=dialog] button', 'Invia 1 commit su origin/feature/vecchio'));
      await idle();
      expect(asked()).toEqual([{ op: 'push', ref: REF, sha: sha(5), destination: 'origin/feature/vecchio', warning }]);
    });

    it('Pull manda il branch e il branch remoto che si vedono', async () => {
      ready({ behind: 2 });
      await open();
      await page.click(top('Pull'));
      await idle();
      expect(asked()).toEqual([{ op: 'pull', ref: REF, destination: 'origin/feature/x' }]);
    });

    it('Riprova di un push manda ciò che il branch è adesso', async () => {
      ready({ ahead: 1 });
      api.ends.set('push', { ok: false, code: 'auth', message: 'Accesso rifiutato' });
      await open();
      await page.click(top('Push'));
      await idle();
      set({ head: sha(6), ahead: 2 });
      await page.store.refresh(['a']);
      await page.settle();
      await page.click(page.byText('.left app-job-output button', 'Riprova'));
      await idle();
      expect(asked().map((o) => 'sha' in o && o.sha)).toEqual([sha(5), sha(6)]);
    });

    it('un push annullato si dice incerto, e propone un fetch', async () => {
      ready({ ahead: 1 });
      api.ends.set('push', { ok: false, code: 'cancelled', message: 'Push annullato, ma origin/feature/x potrebbe averlo già ricevuto: fai fetch per controllare', check: true });
      await open();
      await page.click(top('Push'));
      await idle();
      expect(said('.left')).toContain('esito da controllare');
      expect(page.all('.left app-job-output .ok, .left app-job-output .bad').length).toBe(0);
      await page.click(page.byText('.left app-job-output button', 'Fetch'));
      expect(asked().at(-1)).toEqual({ op: 'fetch' });
    });

    it('un push rifiutato mostra prima la risposta del remoto', async () => {
      ready({ ahead: 1 });
      api.ends.set('push', { ok: false, code: 'rejected', message: 'Il push su origin/feature/x è stato rifiutato', output: 'remote: Serve una revisione\n' });
      await open();
      await page.click(top('Push'));
      await idle();
      const text = said('.left');
      expect(text.indexOf('Serve una revisione')).toBeGreaterThan(0);
      expect(text.indexOf('Serve una revisione')).toBeLessThan(text.indexOf('è stato rifiutato'));
      // Un errore resta finché non lo si chiude.
      await new Promise((ok) => setTimeout(ok, 300));
      await page.click(page.byText('.left app-job-output button', 'Chiudi'));
      expect(page.all('.left app-job-output').length).toBe(0);
    });

    describe('push forzato', () => {
      const amended = (over = {}) => {
        ready({ ahead: 1, behind: 1 });
        api.replacedBy.set(REF, { sha: sha(5), remoteSha: sha(9), commits: [commit(9, { subject: 'versione vecchia' })], added: [commit(5, { subject: 'versione nuova' })], total: { added: 1, replaced: 1 }, ...over });
      };

      it('dopo un amend di un commit già inviato il pulsante diventa "Push forzato…" e apre il dialogo', async () => {
        amended();
        await open();
        await until(() => expect(textOf(top('Push'))).toBe('Push forzato…'));
        await page.click(top('Push forzato…'));
        await page.settle();
        expect(asked()).toEqual([]);
        expect(textOf(dialog().querySelector('h1'))).toContain('origin/feature/x');
      });

      it('il dialogo elenca i commit sostituiti e invia solo ciò che ha mostrato; Invio non conferma', async () => {
        amended();
        await open();
        await page.click(top('Push forzato…'));
        await page.settle();
        const text = textOf(dialog());
        expect([text.includes('versione vecchia'), text.includes('versione nuova'), dialog().querySelectorAll('input[type=checkbox]').length]).toEqual([true, true, 0]);
        expect(document.activeElement?.tagName).toBe('H1');
        // Ciò che si sa dopo l'apertura non cambia ciò che si conferma.
        api.replacedBy.set(REF, { sha: sha(5), remoteSha: sha(8), commits: [commit(8)], total: { added: 1, replaced: 1 } });
        await page.click(page.byText('[role=dialog] button', 'Sostituisci 1 commit'));
        await idle();
        expect(asked()).toEqual([{ op: 'forcePush', ref: REF, sha: sha(5), remoteSha: sha(9), destination: 'origin/feature/x' }]);
      });

      const theirs = (n: number, author: string) => ({ ...commit(n, { author }), lost: { name: author, email: `${author.split(' ')[0]!.toLowerCase()}@example.com`, why: 'author' as const } });
      const banner = () => textOf(page.all('.left [role=alert]')[0]);
      const rows = () => [...dialog().querySelectorAll('section:first-of-type li')].map((l) => [textOf(l.querySelector('.subject')), textOf(l.querySelector('.who'))]);

      it('se si perde lavoro che qui non c\'è il push non parte; il dialogo dice quali commit e perché, e vuole una conferma in più', async () => {
        // Passati da qui e poi tolti: si chiede lo stesso.
        amended({
          integrated: true, total: { added: 1, replaced: 4, lost: 3 },
          commits: [theirs(9, 'Marco Riva'), { ...commit(8), lost: { name: 'Sara Conti', email: 'sara@example.com', why: 'committer' } }, { ...commit(7), lost: { name: 'Giulia Leone', email: 'anna@example.com', why: 'unseen' } }, commit(6)],
        });
        await open();
        await until(() => expect(enabled(top('Push'))).toBe(true));
        expect(textOf(top('Push'))).toBe('Push 1');
        await page.click(top('Push'));
        expect(asked()).toEqual([]);
        expect(banner()).toContain('ha 2 commit con lavoro di Marco Riva e Sara Conti e un tuo commit mai passato da questo branch, che il tuo branch non ha');
        await page.click(page.byText('.left button', 'Push forzato…'));
        await page.settle();
        expect(rows()).toEqual([['commit 9', 'Marco Riva'], ['commit 8', 'tuo, riscritto da Sara Conti'], ['commit 7', 'tuo, mai passato da qui'], ['commit 6', 'Giulia Leone']]);
        expect(textOf(dialog())).toMatch(/3 di questi commit non sono, uguali, nel tuo branch\. C’è lavoro di Marco Riva \(marco@example\.com\) e Sara Conti \(sara@example\.com\)/);
        expect(textOf(dialog())).toContain('Qui il tuo indirizzo è anna@example.com');
        expect(textOf(dialog())).not.toContain('versione precedente');
        const confirm = page.byText('[role=dialog] button', 'Sostituisci 4 commit') as HTMLButtonElement;
        expect(confirm.disabled).toBe(true);
        await page.click(dialog().querySelector('input')!);
        expect(confirm.disabled).toBe(false);
      });

      it('"la versione precedente" si legge solo se lo è; altrimenti sono commit riscritti o tolti qui', async () => {
        amended();
        await open();
        await page.click(top('Push forzato…'));
        await page.settle();
        expect(textOf(dialog())).toContain('la versione precedente degli stessi commit');
        await page.click(page.byText('[role=dialog] button', 'Annulla'));
        amended({ previous: false });
        await page.click(top('Push forzato…'));
        await page.settle();
        expect([textOf(dialog()).includes('versione precedente'), textOf(dialog()).includes('già riscritto o tolto qui')]).toEqual([false, true]);
      });

      it('a chi si è visto togliere i propri commit non si dice mai di buttarli: si leggono, e il push forzato resta possibile', async () => {
        amended({ integrated: false, commits: [theirs(9, 'Marco Riva')], added: [{ ...commit(5, { subject: 'mio lavoro di ieri' }), unsent: true }], total: { added: 1, replaced: 1, lost: 1 } });
        await open();
        await page.click(top('Push'));
        expect(banner()).toMatch(/non c’è «mio lavoro di ieri», che è solo qui/);
        expect(banner()).not.toMatch(/reset|nulla/);
        expect(page.byText('.left button', 'Push forzato…')).toBeTruthy();
      });

      it('se il remoto ha già tutto con altri commit lo si dice, e il push forzato non si propone', async () => {
        amended({ integrated: false, commits: [theirs(9, 'Marco Riva')], total: { added: 1, replaced: 1, lost: 1, unsent: 0 } });
        await open();
        await until(() => expect(enabled(top('Push'))).toBe(true));
        await page.click(top('Push'));
        expect(banner()).toMatch(/ha già tutto ciò che c’è qui, con altri commit.*senza perdere nulla.*git reset --keep origin\/feature\/x/);
        expect(page.all('.left button').some((b) => b.textContent!.includes('forzato'))).toBe(false);
        // Nemmeno se lo si scopre dalla finestra già aperta.
        page.fixture.debugElement.query((d) => d.name === 'app-repo-actions').componentInstance.force();
        await page.settle();
        await page.settle();
        expect([textOf(dialog()), [...dialog().querySelectorAll('button')].some((b) => b.textContent!.includes('Sostituisci'))]).toEqual([expect.stringContaining('Il remoto ha già tutto'), false]);
      });

      it('se nel frattempo il remoto è cambiato lo dice, e per riprovare si ricontrolla tutto', async () => {
        amended();
        api.ends.set('forcePush', { ok: false, code: 'rejected', message: 'origin/feature/x non è più al commit mostrato: fai fetch e ricontrolla prima di sostituirlo' });
        await open();
        await page.click(top('Push forzato…'));
        await page.settle();
        await page.click(page.byText('[role=dialog] button', 'Sostituisci 1 commit'));
        await until(() => expect(textOf(dialog())).toContain('non è più al commit mostrato'));
        expect([...dialog().querySelectorAll('button')].some((b) => b.textContent!.includes('Sostituisci'))).toBe(false);
        api.replacedBy.set(REF, { sha: sha(5), remoteSha: sha(8), integrated: false, commits: [theirs(8, 'Marco Riva')], total: { added: 1, replaced: 1, lost: 1 } });
        await page.click(page.byText('[role=dialog] button', 'Fetch e ricontrolla'));
        await until(() => expect(textOf(dialog())).toContain('Marco Riva'));
        expect(asked().map((o) => o.op)).toEqual(['forcePush', 'fetch']);
      });

      it('se nel repository comincia un\'altra operazione la conferma si ferma e dice perché', async () => {
        amended();
        api.hold('end:fetch');
        await open();
        await page.click(top('Push forzato…'));
        await page.settle();
        TestBed.inject(Ops).start('w1', 'a', { op: 'fetch' }, 'top');
        const confirm = () => page.byText('[role=dialog] button', 'Sostituisci 1 commit') as HTMLButtonElement;
        await until(() => expect(textOf(dialog())).toContain('Fetch in corso: aspetta che finisca'));
        expect(confirm().disabled).toBe(true);
        await page.click(confirm());
        expect(asked().map((o) => o.op)).toEqual(['fetch']);
      });

      it('su un branch protetto il push forzato non è disponibile, con spiegazione', async () => {
        ready({ branch: 'develop', upstream: 'origin/develop', ahead: 1, behind: 1 }, {});
        await open();
        const button = top('Push forzato…');
        expect([enabled(button), textOf(page.all(`#${button.getAttribute('aria-describedby')}`)[0])]).toEqual([false, expect.stringContaining('Su develop il push forzato non è permesso')]);
        await page.click(button);
        expect([asked(), page.all('[role=dialog]').length]).toEqual([[], 0]);
      });
    });

    it('"locked" mostra "Un altro programma sta usando questo repository" e Riprova', async () => {
      api.ends.set('fetch', { ok: false, code: 'locked', message: 'Un altro processo git sta usando il repository: attendi che finisca e riprova' });
      await open();
      await page.click(top('Fetch'));
      await idle();
      expect(said('.left')).toContain('Un altro programma sta usando questo repository');
      await page.click(page.byText('.left app-job-output button', 'Riprova'));
      expect(asked()).toEqual([{ op: 'fetch' }, { op: 'fetch' }]);
    });

    it('"diverged" spiega che rebase e merge arriveranno in seguito', async () => {
      api.ends.set('pull', { ok: false, code: 'diverged', message: 'Il branch e origin/feature/x sono divergenti' });
      await open();
      await page.click(top('Pull'));
      await idle();
      expect(said('.left')).toMatch(/rebase e merge arriveranno in seguito/i);
    });

    it('un rifiuto del server prima di partire si legge, e non sembra partito nulla', async () => {
      api.errors.set('op:fetch', new ApiError('Il server si sta chiudendo', 503));
      await open();
      await page.click(top('Fetch'));
      await idle();
      expect(said('.left')).toContain('Il server si sta chiudendo');
    });
  });

  describe('branch', () => {
    const menu = async () => { await page.click(page.all('app-branch-menu button')[0]!); await page.settle(); };
    const options = () => page.all('.panel [role=option]').map(textOf);

    it('il menù elenca i branch locali e quelli solo sul remoto, con lo stato, e si cerca', async () => {
      api.branchList = [branch('feature/x', { sha: sha(5) }), branch('feature/y', { ahead: 2, state: 'ahead' }), branch('develop', { missing: 0, state: 'pushed' })];
      await open();
      await menu();
      expect(options()).toEqual([expect.stringMatching(/^feature\/x .*attivo/), expect.stringMatching(/^develop/), expect.stringMatching(/^feature\/y .*2 da inviare/), expect.stringMatching(/^origin\/di-altri .*solo sul remoto/)]);
      await page.type('.panel input', 'altri');
      expect(options().length).toBe(1);
      await page.key(page.all('.panel input')[0]!, { key: 'Enter' });
      expect(asked()).toEqual([{ op: 'switch', ref: 'refs/remotes/origin/di-altri' }]);
    });

    it('un branch aperto in un altro worktree porta alla sua tab, senza cambiare branch', async () => {
      api.reposBy.set('w1', [repo('a'), repo('b'), repo('core', { main: 'a', path: '/altrove/core' })]);
      await open();
      await menu();
      expect(options().find((o) => o.startsWith('develop'))).toContain('Apri quella tab');
      await page.click(page.byText('.panel [role=option]', 'develop'));
      expect([asked(), page.store.activeTab()]).toEqual([[], 'core']);
    });

    it('lo riconosce anche se il percorso passa da un collegamento', async () => {
      api.branchList = [branch('feature/x', { sha: sha(5) }), branch('develop', { worktree: '/private/altrove/core', worktreeId: 'core' })];
      api.reposBy.set('w1', [repo('a'), repo('b'), repo('core', { main: 'a', path: '/altrove/core' })]);
      await open();
      await menu();
      expect(options().find((o) => o.startsWith('develop'))).toContain('Apri quella tab');
    });

    it('se il worktree non è nel workspace si dice dov\'è, e non parte nulla', async () => {
      await open();
      await menu();
      expect(options().find((o) => o.startsWith('develop'))).toContain('/altrove/core');
      await page.click(page.byText('.panel [role=option]', 'develop'));
      expect(asked()).toEqual([]);
    });

    it('"dirty" elenca i file', async () => {
      api.branchList = [branch('feature/x', { sha: sha(5) }), branch('feature/y')];
      api.ends.set('switch', { ok: false, code: 'dirty', message: 'Questi file verrebbero sovrascritti: a.ts', output: 'error: Your local changes to the following files would be overwritten by checkout:\n\ta.ts\n\tb.ts\nAborting\n' });
      await open();
      await menu();
      await page.click(page.byText('.panel [role=option]', 'feature/y'));
      await idle();
      expect(page.all('.left app-job-output li').map(textOf)).toEqual(['a.ts', 'b.ts']);
    });

    it('nuovo branch: parte dall\'integrazione sul remoto, e il nome si controlla mentre lo si scrive', async () => {
      set({ lastFetch: Date.now() - 3 * 86_400_000 });
      await open();
      await page.click(top('Nuovo branch'));
      const create = () => page.byText('[role=dialog] button', 'Crea') as HTMLButtonElement;
      expect([create().disabled, textOf(dialog()).includes('3 giorni fa')]).toEqual([true, true]);
      expect((dialog().querySelector('select')!).value).toBe('refs/remotes/origin/develop');
      for (const [name, why] of [['con spazi', 'spazi'], ['develop', 'Esiste già'], ['Feature/x', 'Esiste già'], ['feature', 'feature/x'], ['a..b', 'non è valido'], ['-x', 'non è valido'], ['a.lock', 'non è valido'], ['a/', 'non è valido']] as const) {
        await page.type('[role=dialog] input', name);
        expect([name, create().disabled, textOf(dialog().querySelector('.error'))]).toEqual([name, true, expect.stringContaining(why)]);
      }
      await page.type('[role=dialog] input', 'feature/S3-9');
      expect(create().disabled).toBe(false);
      await page.click(create());
      await idle();
      expect(asked()).toEqual([{ op: 'createBranch', name: 'feature/S3-9', from: 'refs/remotes/origin/develop' }]);
      expect(page.all('[role=dialog]').length).toBe(0);
    });

    it('se il branch non si riesce a creare la finestra resta, con il nome scritto', async () => {
      api.ends.set('createBranch', { ok: false, code: 'invalid', message: 'Il nome del branch non è valido' });
      await open();
      await page.click(top('Nuovo branch'));
      await page.type('[role=dialog] input', 'feature/S3-9');
      await page.click(page.byText('[role=dialog] button', 'Crea'));
      await idle();
      expect([textOf(dialog()), (dialog().querySelector('input')!).value]).toEqual([expect.stringContaining('Il nome del branch non è valido'), 'feature/S3-9']);
    });
  });

  describe('la cartella è stata cancellata', () => {
    const remove = async () => {
      api.reposBy.set('w1', [repo('b')]);
      api.statusBy.set('w1', [status('b', { head: sha(5) })]);
      await page.store.refresh();
      await page.settle();
    };
    const panel = () => textOf(page.all('#tab-panel')[0]);

    it('la tab lo dice, con il percorso, e offre di chiuderla', async () => {
      await open();
      await remove();
      expect(page.store.activeTab()).toBe('a');
      expect(panel()).toMatch(/La cartella non esiste più.*\/progetti\/w1\/a/);
      expect([panel().includes('messaggio'), page.all('app-repo-tab').length, page.all('#tab-panel [role=alert]').length]).toEqual([false, 0, 0]);
      expect(page.byText('[role=tab]', 'a, la cartella non esiste più')).toBeTruthy();
      await page.click(page.byText('#tab-panel button', 'Chiudi la tab'));
      expect(page.store.tabs()).toEqual(['b']);
    });

    it('se ne accorge il controllo del file aperto, senza aspettare la rilettura di tutto', async () => {
      files(M('a.ts'));
      await open();
      api.errors.set('file', new ApiError('La cartella del repository non esiste più', 404));
      api.statusBy.set('w1', [status('a', { error: 'La cartella del repository non esiste più', missing: true }), status('b', { head: sha(5) })]);
      page.all('aside')[0]!.dispatchEvent(new PointerEvent('pointerenter'));
      await until(() => expect(panel()).toContain('La cartella non esiste più'));
    });

    it('un messaggio di commit cominciato lì si legge ancora, e non si perde chiudendola', async () => {
      await openChanges();
      await write('feat: cominciato\n\ncon un <b>corpo</b>');
      await remove();
      expect(panel()).toContain('un messaggio di commit non ancora usato');
      expect(textOf(page.all('#tab-panel pre')[0])).toBe('feat: cominciato con un <b>corpo</b>');
      await page.click(page.byText('#tab-panel button', 'Chiudi la tab'));
      await until(() => expect(Object.values((api.saved['drafts'] as Record<string, Record<string, { text: string }>>)['a']!).map((d) => d.text)).toEqual(['feat: cominciato\n\ncon un <b>corpo</b>']));
    });
  });

  describe('operazione in sospeso', () => {
    const banner = () => textOf(page.all('app-pending-banner')[0]);

    it('con un\'operazione in sospeso compare un avviso con il nome dell\'operazione, e per i conflitti "Apri strumento esterno"', async () => {
      set({ pending: 'merge', files: [{ path: 'a.ts', index: 'U', worktree: 'U' }, S('b.ts')], message: 'Merge branch \'y\'' });
      await open();
      expect(banner()).toMatch(/merge in sospeso.*1 file in conflitto/i);
      await page.click(page.byText('app-pending-banner button', 'Apri strumento esterno'));
      expect(asked()).toEqual([{ op: 'mergetool' }]);
      expect([enabled(commitButton()), enabled(top('Pull')), enabled(top('Push'))]).toEqual([false, false, false]);
    });

    it('un merge con tutto risolto si conclude con un commit, con il messaggio già pronto', async () => {
      set({ pending: 'merge', files: [], message: 'Merge branch \'y\'' });
      await open();
      expect(banner()).toContain('con un commit');
      expect([field().value, textOf(commitButton()), enabled(commitButton()), amend().disabled]).toEqual(['Merge branch \'y\'', 'Concludi il merge', true, true]);
      await page.click(commitButton());
      expect(asked()).toEqual([expect.objectContaining({ op: 'commit', message: 'Merge branch \'y\'', seen: expect.objectContaining({ pending: 'merge' }) })]);
    });

    it('durante un rebase il commit è fermo, e si dice come si conclude', async () => {
      set({ pending: 'rebase', files: [S('a.ts')], branch: null });
      await open();
      await write('feat: uno');
      expect([banner(), enabled(commitButton())]).toEqual([expect.stringMatching(/rebase in sospeso.*git rebase --continue/i), false]);
    });
  });
});
