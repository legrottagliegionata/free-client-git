import { getDebugNode } from '@angular/core';
import type { RepoStatus } from '../../../../shared/api';
import { ApiError } from '../core/api';
import { branch, changes, FakeApi, groupRow, inRepo, onRemote, repo, SHA, status, ticket, workspace } from '../testing/fake-api';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { Hint } from '../ui/hint';
import { Overview } from './overview';

const CACHE = 'feature/S3-704-cache-in-transazione';

describe('Panoramica', () => {
  let api: FakeApi;
  const view = (name: 'repos' | 'tickets', more: object = {}) => { api.saved = { workspaces: { w1: { view: name, ...more } } }; };
  const open = async () => {
    const page = await render(Overview, api);
    await vi.waitFor(async () => { await page.settle(); expect(page.store.tickets()).not.toBeNull(); });
    await page.settle();
    return page;
  };
  const set = (id: string, over: Partial<RepoStatus>) => {
    api.statusBy.set('w1', api.statusBy.get('w1')!.map((s) => (s.id === id ? status(id, over) : s)));
  };
  const row = (page: Page<Overview>, id: string) => page.all(`tr[data-repo="${id}"]`)[0]!;
  const card = (page: Page<Overview>, code: string) => page.all(`[data-ticket="${code}"]`)[0]!;
  const branches = (page: Page<Overview>, code: string) => [...card(page, code).querySelectorAll<HTMLElement>('[data-branch]')];
  const inside = (element: HTMLElement, selector: string, text: string) => {
    const found = [...element.querySelectorAll<HTMLElement>(selector)].find((e) => `${textOf(e)} ${e.getAttribute('aria-label') ?? ''}`.includes(text));
    if (!found) throw new Error(`Nessun ${selector} con "${text}" in: ${textOf(element)}`);
    return found;
  };
  const toolbar = (page: Page<Overview>, name: string) => page.all(`[data-action="${name}"]`)[0]!;
  const numberOf = (button: HTMLElement) => textOf(button.querySelector('.number'));

  beforeEach(() => {
    api = new FakeApi();
    api.add(workspace('w1'), ['core', 'utils', 'jdbc', 'docs'].map((name) => repo(name)));
  });
  afterEach(cleanup);

  describe('per repository', () => {
    beforeEach(() => view('repos'));

    it('la tabella mostra "+2 altri branch" quando otherAhead è 2', async () => {
      set('core', { otherAhead: 2 });
      set('utils', { otherAhead: 1 });
      const page = await open();
      expect(textOf(row(page, 'core'))).toContain('+2 altri branch');
      expect(textOf(row(page, 'utils'))).toContain('+1 altro branch');
      expect(textOf(row(page, 'jdbc'))).not.toContain('branch');
    });

    it('il testo è "non in master" quando integration è refs/remotes/origin/master', async () => {
      set('core', { branch: CACHE, integration: 'refs/remotes/origin/master' });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { missing: 3 }))])]);
      const page = await open();
      expect(textOf(row(page, 'core'))).toContain('3 non in master');
      page.store.setView('tickets');
      await page.settle();
      expect(textOf(branches(page, 'S3-704')[0])).toContain('3 non in master');
    });

    it('accanto a ↑ e ↓ si legge quando è avvenuto l\'ultimo fetch', async () => {
      for (const id of ['core', 'utils', 'jdbc', 'docs']) set(id, { lastFetch: Date.now() - 4 * 60_000 - 5_000 });
      const page = await open();
      expect(textOf(row(page, 'core'))).toContain('4 minuti fa');
      const [shown, about] = ['.fetched > span:first-child', '.fetched > .unseen'];
      expect([shown, about].map((s) => textOf(page.all(s)[0]))).toEqual(['Ultimo fetch 4 minuti fa', 'Vale per tutti i repository']);
      // Il numero più debole è quello che conta: basta un repository vecchio.
      set('core', { lastFetch: Date.now() - 3 * 86_400_000 - 5_000 });
      await page.store.refresh();
      await page.settle();
      expect([shown, about].map((s) => textOf(page.all(s)[0]))).toEqual(['Fetch più vecchio 3 giorni fa', 'Il più vecchio è di core']);
      set('core', { lastFetch: null });
      await page.store.refresh();
      await page.settle();
      expect([shown, about].map((s) => textOf(page.all(s)[0]))).toEqual(['Fetch mai fatto in 1 repository', 'Mai fatto in core']);
    });

    it('mostra branch, modifiche, stash e operazioni in sospeso; un worktree sta sotto il suo repository e un errore si legge', async () => {
      api.reposBy.set('w1', [repo('core'), repo('core-704', { main: 'core' }), repo('rotto')]);
      api.statusBy.set('w1', [
        status('core', { ahead: 2, behind: 1, stash: 1, pending: 'merge', files: changes(3) }), status('core-704', { branch: CACHE, stash: 1 }), status('rotto', { error: 'La cartella del repository non esiste più' }),
      ]);
      const page = await open();
      const text = textOf(row(page, 'core'));
      for (const part of ['merge', 'divergente: 2 da inviare, 1 da ricevere', '3 file modificati', '1 stash']) expect(text).toContain(part);
      expect(row(page, 'core-704').classList.contains('linked')).toBe(true);
      // Lo stash è del repository intero: il worktree non lo ripete.
      expect(textOf(row(page, 'core-704'))).not.toContain('stash');
      expect(textOf(row(page, 'rotto'))).toContain('non esiste più');
    });

    it('un branch che non ci sta perde il prefisso, come nella barra laterale, ma resta intero nel nome accessibile', async () => {
      const long = 'feature/S3-704/cache-in-transazione';
      set('core', { branch: long });
      set('utils', { branch: 'feature/S3-1' });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(long))])]);
      const page = await open();
      expect(['core', 'utils'].map((id) => textOf(row(page, id).querySelector('td.branch')))).toEqual(['S3-704/cache-in-transazione', 'feature/S3-1']);
      expect(row(page, 'core').querySelector('button.open')!.getAttribute('aria-label')).toBe(`Apri core, ${long}`);
      page.store.setView('tickets');
      await page.settle();
      const [line] = branches(page, 'S3-704');
      expect([textOf(line!.querySelector('.branch .wide')), textOf(line!.querySelector('.branch .narrow'))]).toEqual([long, 'S3-704/cache-in-transazione']);
      expect(line!.querySelector('button.open')!.getAttribute('aria-label')).toContain(long);
      expect(textOf(card(page, 'S3-704').querySelector('.title'))).toBe('cache-in-transazione');
    });

    it('ogni pulsante di sola icona ha un suggerimento, anche nella finestra delle azioni', async () => {
      api.ticketsBy.set('w1', [ticket('S3-650', [inRepo('core', branch('feature/S3-650-a', { state: 'ahead', ahead: 1 })), inRepo('docs', branch('feature/S3-650-b', { state: 'check', gone: true, missing: 1 }))])]);
      api.groupRows = [groupRow('core', 'feature/S3-650-a')];
      const page = await open();
      const check = (least: number) => {
        const bare = page.all('.button.bare, .button.dots');
        expect(bare.length).toBeGreaterThanOrEqual(least);
        expect(bare.filter((b) => !getDebugNode(b)!.injector.get(Hint, null)).map((b) => b.getAttribute('aria-label'))).toEqual([]);
      };
      await page.click(row(page, 'core').querySelector('input')!);
      check(1);
      page.store.setView('tickets');
      await page.settle();
      await page.click(page.byText('button', 'Segna concluso'));
      check(3);
      await page.click(toolbar(page, 'push'));
      check(4);
    });

    it('i conteggi "non in" arrivano dopo, senza ricreare le righe', async () => {
      set('core', { branch: CACHE });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { missing: 3 }))])]);
      const release = api.hold('tickets:w1');
      const page = await render(Overview, api);
      const before = row(page, 'core');
      expect(textOf(before)).not.toContain('non in');
      expect(before.querySelectorAll('.bone').length).toBe(1);
      // Su develop non c'è nulla da aspettare.
      expect(row(page, 'utils').querySelectorAll('.bone').length).toBe(0);
      expect([numberOf(toolbar(page, 'push')), numberOf(toolbar(page, 'pull'))]).toEqual(['', '0']);
      release();
      await vi.waitFor(async () => { await page.settle(); expect(textOf(before)).toContain('3 non in develop'); });
      expect(row(page, 'core')).toBe(before);
    });

    it('con una selezione le azioni valgono per le righe scelte, e lo dicono', async () => {
      set('core', { branch: CACHE, ahead: 1 });
      set('utils', { behind: 2 });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { state: 'ahead', ahead: 1 })), inRepo('jdbc', branch(CACHE, { state: 'ahead', ahead: 1 }))])]);
      const page = await open();
      expect([numberOf(toolbar(page, 'pull')), numberOf(toolbar(page, 'push'))]).toEqual(['1', '2']);
      expect(toolbar(page, 'push').getAttribute('aria-label')).toBe('Push di tutto il workspace: 2 branch');
      await page.click(row(page, 'core').querySelector('input')!);
      expect(textOf(page.all('.chosen')[0])).toContain('1 selezionato');
      expect([numberOf(toolbar(page, 'pull')), numberOf(toolbar(page, 'push'))]).toEqual(['0', '1']);
      expect(textOf(toolbar(page, 'push'))).toBe('Push di 1 1');
      expect(toolbar(page, 'push').getAttribute('aria-label')).toBe('Push del repository selezionato: 1 branch');
      await page.click(toolbar(page, 'push'));
      expect(api.previews).toEqual([{ action: 'push', targets: [{ repo: 'core', ref: null, sha: null }] }]);
    });

    it('con un filtro e senza selezione i pulsanti valgono solo per ciò che è mostrato, e lo dicono', async () => {
      set('core', { branch: CACHE, upstream: `origin/${CACHE}`, ahead: 1 });
      set('utils', { behind: 2 });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { state: 'ahead', ahead: 1 })), inRepo('core', branch('feature/S3-9', { state: 'ahead', ahead: 1 }))])]);
      const page = await open();
      const labels = () => page.all('[data-action]').map(textOf);
      expect(labels()).toEqual(['Fetch', 'Pull 1', 'Push 2']);
      await page.type('.filter input', 'o');
      expect(page.all('tr[data-repo]').map((r) => r.dataset['repo'])).toEqual(['core', 'utils', 'jdbc', 'docs']);
      await page.type('.filter input', 'c');
      const shown = page.all('tr[data-repo]').map((r) => r.dataset['repo']!);
      expect(shown).toEqual(['core', 'jdbc', 'docs']);
      expect(labels()).toEqual(['Fetch dei 3 mostrati', 'Pull dei 3 mostrati 0', 'Push dei 3 mostrati 1']);
      await page.click(toolbar(page, 'push'));
      expect(api.previews.at(-1)!.targets).toEqual(shown.map((repo) => ({ repo, ref: null, sha: null })));
      expect(textOf(page.all('[role=dialog] h1')[0])).toBe('Push · 3 repository mostrati');
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      await page.click(toolbar(page, 'fetch'));
      expect(api.runs.at(-1)!.targets.map((t) => t.repo)).toEqual(shown);
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      await page.type('.filter input', 'inesistente');
      expect(page.all('[data-action]').map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true, true]);
    });

    it('"seleziona tutti" prende solo le righe filtrate; quelle scelte e poi nascoste si dicono', async () => {
      const page = await open();
      await page.type('.filter input', 'docs');
      await page.click(page.all('thead input')[0]!);
      expect(textOf(page.all('.chosen')[0])).toContain('1 selezionato');
      await page.type('.filter input', 'utils');
      expect(textOf(page.all('.chosen')[0])).toContain('1 nascosto dal filtro');
      await page.click(page.byText('.chosen button', 'Deseleziona'));
      expect(page.all('.chosen').length).toBe(0);
    });

    it('la tabella si usa da tastiera: frecce tra le righe, Spazio e Invio sui controlli della riga', async () => {
      const page = await open();
      const boxes = page.all('tbody input');
      expect(boxes.filter((b) => b.tabIndex === 0).length).toBe(1);
      boxes[0]!.focus();
      await page.key(boxes[0]!, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(boxes[1]);
      expect(boxes[1]!.tabIndex).toBe(0);
      await page.click(row(page, 'utils').querySelector<HTMLElement>('button.open')!);
      expect(page.store.activeTab()).toBe('utils');
    });

    it('il fetch di una riga di worktree vale una volta sola per il suo repository', async () => {
      api.reposBy.set('w1', [repo('core'), repo('core-704', { main: 'core' }), repo('locale')]);
      api.statusBy.set('w1', [status('core'), status('core-704', { branch: CACHE }), status('locale', { hasRemote: false, upstream: null })]);
      const page = await open();
      await page.click(toolbar(page, 'fetch'));
      expect(api.runs).toEqual([{ action: 'fetch', targets: [{ repo: 'core', ref: null, sha: null }] }]);
      expect(textOf(page.all('[role=dialog]')[0])).toContain('Il repository non ha un remoto');
    });
  });

  describe('per ticket', () => {
    beforeEach(() => view('tickets'));

    it('da un ticket si aprono tutti i suoi repository in tab; le azioni valgono per il ticket o per un solo gruppo', async () => {
      api.reposBy.get('w1')!.splice(1, 0, repo('core-704', { main: 'core' }));
      api.statusBy.get('w1')!.push(status('core-704', { branch: 'feature/S3-650-a', behind: 1 }));
      api.ticketsBy.set('w1', [ticket('S3-650', [
        inRepo('core', branch('feature/S3-650-a', { state: 'ahead', ahead: 1, worktree: '/progetti/w1/core-704' })), inRepo('utils', branch('feature/S3-650-a', { state: 'ahead', ahead: 2 })),
        inRepo('jdbc', branch('feature/S3-650-b', { state: 'unpublished', upstream: null })), inRepo('docs', branch('feature/S3-650-b', { state: 'ahead', ahead: 1 })),
        onRemote('utils', 'feature/S3-650-c'),
      ])]);
      api.groupRows = ['core', 'utils'].map((id) => groupRow(id, 'feature/S3-650-a')).concat(['jdbc', 'docs'].map((id) => groupRow(id, 'feature/S3-650-b')));
      const page = await open();
      const box = card(page, 'S3-650');
      expect(textOf(box)).toContain('4 repository');
      const push = inside(box, '.head button', 'Push');
      expect([numberOf(push), push.getAttribute('aria-label')]).toEqual(['3', 'Push di S3-650: 3 branch']);

      await page.click(push);
      // Un branch solo sul remoto non si invia: il server rifiuterebbe tutta la richiesta.
      expect(api.previews[0]!.targets.map((t) => `${t.repo} ${t.ref}`)).toEqual([
        'core refs/heads/feature/S3-650-a', 'utils refs/heads/feature/S3-650-a', 'jdbc refs/heads/feature/S3-650-b', 'docs refs/heads/feature/S3-650-b',
      ]);
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      await page.click(inside(box, '.group button', 'Push di feature/S3-650-b'));
      expect(api.previews[1]!.targets.map((t) => t.repo)).toEqual(['jdbc', 'docs']);
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));

      // Il pull riguarda la cartella in cui il branch è aperto: qui un worktree.
      await page.click(inside(box, '.head button', 'Altre azioni'));
      await page.click(page.byText('[role=menuitem]', 'Pull'));
      expect(api.previews[2]).toEqual({ action: 'pull', targets: [{ repo: 'core-704', ref: 'refs/heads/feature/S3-650-a', sha: null }] });
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));

      await page.click(inside(box, '.head button', 'Apri in tab'));
      expect([page.store.tabs(), page.store.activeTab()]).toEqual([['core-704', 'utils', 'jdbc', 'docs'], 'core-704']);
    });

    it('in un ticket con nomi diversi i branch da soli vengono prima dei gruppi, e hanno il loro push', async () => {
      const ahead = { state: 'ahead' as const, ahead: 1 };
      api.ticketsBy.set('w1', [ticket('S3-650', [inRepo('core', branch('feature/S3-650-a', ahead)), inRepo('utils', branch('feature/S3-650-a', ahead)), inRepo('docs', branch('feature/S3-650-b', ahead))])]);
      const page = await open();
      const box = card(page, 'S3-650');
      expect([...box.querySelectorAll<HTMLElement>('.group h3, [data-branch] .name')].map(textOf)).toEqual(['docs', 'feature/S3-650-a', 'core', 'utils']);
      await page.click(inside(branches(page, 'S3-650')[0]!, 'button', 'Push di feature/S3-650-b'));
      expect(api.previews[0]!.targets.map((t) => t.repo)).toEqual(['docs']);
    });

    it('per aprire più di 8 tab insieme chiede conferma', async () => {
      const names = Array.from({ length: 9 }, (_, n) => `r${n}`);
      api.reposBy.set('w1', names.map((name) => repo(name)));
      api.statusBy.set('w1', names.map((name) => status(name)));
      api.ticketsBy.set('w1', [ticket('S3-704', names.map((name) => inRepo(name, branch(CACHE))))]);
      const page = await open();
      const button = inside(card(page, 'S3-704'), 'button', 'Apri in tab');
      await page.click(button);
      expect(textOf(page.all('[role=dialog]')[0])).toContain('Aprire 9 tab?');
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      expect(page.store.tabs()).toEqual([]);
      await page.click(button);
      await page.click(page.byText('[role=dialog] button', 'Apri 9 tab'));
      expect(page.store.tabs().length).toBe(9);
    });

    it('un branch indietro mostra "2 dietro" quando late è 2', async () => {
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { late: 2 })), inRepo('utils', branch(CACHE))])]);
      const page = await open();
      expect(branches(page, 'S3-704').map((r) => textOf(r).includes('2 dietro'))).toEqual([true, false]);
      expect(textOf(branches(page, 'S3-704')[1])).not.toContain('dietro');
    });

    it('un branch remoteOnly è segnato "solo sul remoto"; se in un ticket sono più di 3 stanno chiusi in una riga "altri 29 branch solo sul remoto"', async () => {
      const remote = Array.from({ length: 29 }, (_, n) => onRemote('docs', `feature/S3-161-remoto-${n}`));
      api.ticketsBy.set('w1', [
        ticket('S3-704', [inRepo('core', branch(CACHE)), onRemote('utils', CACHE)]),
        ticket('S3-161', [inRepo('core', branch('feature/S3-161-mio')), ...remote]),
      ]);
      const page = await open();
      expect(branches(page, 'S3-704').map((r) => textOf(r).includes('solo sul remoto'))).toEqual([false, true]);
      expect(branches(page, 'S3-161').length).toBe(1);
      const more = inside(card(page, 'S3-161'), 'button', 'altri 29 branch solo sul remoto');
      expect(more.getAttribute('aria-expanded')).toBe('false');
      await page.click(more);
      expect(branches(page, 'S3-161').length).toBe(30);
      expect(more.getAttribute('aria-expanded')).toBe('true');
    });

    it('i ticket chiusi sono compressi in fondo', async () => {
      const done = branch('feature/S3-688-permessi', { state: 'done', missing: 0 });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE))]), ticket(null, [inRepo('utils', branch('prova'))]), ticket('S3-688', [inRepo('core', done)], true)]);
      const page = await open();
      expect(page.all('[data-ticket]').map((c) => [c.dataset['ticket'], c.querySelector('.head button')!.getAttribute('aria-expanded')])).toEqual([
        ['S3-704', 'true'], ['', 'true'], ['S3-688', 'false'],
      ]);
      expect(textOf(card(page, ''))).toContain('Branch senza ticket');
      expect(textOf(card(page, 'S3-688'))).toContain('permessi 1 repository · concluso');
      expect(textOf(card(page, 'S3-688'))).toContain('tutto in develop');
      expect(branches(page, 'S3-688').length).toBe(0);
      await page.click(card(page, 'S3-688').querySelector<HTMLElement>('.head button')!);
      expect(branches(page, 'S3-688').length).toBe(1);
      // La scelta si ricorda.
      await vi.waitFor(() => expect(api.saved).toMatchObject({ workspaces: { w1: { open: { 'ticket:S3-688': true } } } }));
    });

    it('"Segna concluso" compare solo su "da controllare"', async () => {
      const gone = { gone: true, state: 'check' as const, missing: 2, hint: 'c'.repeat(40) };
      api.bodies.set('c'.repeat(40), 'S3-690 indici\n\ncorpo');
      api.ticketsBy.set('w1', [ticket('S3-690', [
        inRepo('core', branch('hotfix/S3-690', gone)), inRepo('utils', branch('hotfix/S3-690', { state: 'ahead', ahead: 1 })), inRepo('jdbc', branch('hotfix/S3-690')),
      ])]);
      const page = await open();
      const rows = branches(page, 'S3-690');
      expect(rows.map((r) => textOf(r).includes('Segna concluso'))).toEqual([true, false, false]);
      expect(textOf(rows[0])).toContain('cccccccc');
      expect(textOf(rows[0])).toContain('S3-690 indici');
      expect(textOf(rows[0])).not.toContain('corpo');

      await page.click(inside(rows[0]!, 'button', 'Segna concluso'));
      expect(api.list[0]!.done).toEqual({ '/progetti/w1/core': { 'refs/heads/hotfix/S3-690': SHA } });
      expect(textOf(branches(page, 'S3-690')[0])).toContain('concluso');
      const undo = page.byText('.told button', 'Annulla');
      expect(document.activeElement).toBe(undo);
      await page.click(undo);
      expect(api.list[0]!.done).toEqual({});
      expect(textOf(branches(page, 'S3-690')[0])).toContain('da controllare');
    });

    it('un ticket si comprime, si filtra e mostra un titolo ricavato dal branch', async () => {
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE))]), ticket('S3-712', [inRepo('docs', branch('feature/S3-712-tema-scuro'))])]);
      const page = await open();
      expect(textOf(card(page, 'S3-704').querySelector('.title'))).toBe('cache-in-transazione');
      await page.click(card(page, 'S3-704').querySelector<HTMLElement>('.head button')!);
      expect(branches(page, 'S3-704').length).toBe(0);
      await page.type('.filter input', 'scuro docs');
      expect(page.all('[data-ticket]').map((c) => c.dataset['ticket'])).toEqual(['S3-712']);
      await page.type('.filter input', 'inesistente');
      expect(textOf(page.el)).toContain('Nessun ticket corrisponde');
    });

    it('dopo un push la riga e i numeri seguono lo stato del repository, senza aspettare che i ticket si rileggano', async () => {
      set('core', { branch: CACHE, upstream: `origin/${CACHE}`, ahead: 1 });
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE, { state: 'ahead', ahead: 1 })), inRepo('utils', branch(CACHE, { state: 'ahead', ahead: 1 }))])]);
      const page = await open();
      expect(numberOf(toolbar(page, 'push'))).toBe('2');
      api.hold('tickets:w1');
      set('core', { branch: CACHE, upstream: `origin/${CACHE}` });
      await page.store.refresh(['core']);
      await page.settle();
      expect(branches(page, 'S3-704').map((r) => textOf(r.querySelector('app-state-badge')))).toEqual(['inviato', '1 da inviare']);
      expect(numberOf(toolbar(page, 'push'))).toBe('1');
    });

    it('con un filtro i pulsanti valgono per i ticket mostrati, mai per altro', async () => {
      api.ticketsBy.set('w1', [
        ticket('S3-704', [inRepo('core', branch(CACHE, { state: 'ahead', ahead: 1 })), onRemote('docs', CACHE)]),
        ticket('S3-705', [inRepo('utils', branch('feature/S3-705', { state: 'ahead', ahead: 1 }))]),
        ticket('S3-9', [inRepo('jdbc', branch('feature/S3-9', { state: 'ahead', ahead: 1 })), inRepo('core', branch('feature/S3-9'))]),
      ]);
      const page = await open();
      await page.type('.filter input', 's3-70');
      expect(page.all('[data-action]').map(textOf)).toEqual(['Fetch dei 2 mostrati', 'Pull dei 2 mostrati 0', 'Push dei 2 mostrati 2']);
      await page.click(toolbar(page, 'push'));
      expect(api.previews.at(-1)!.targets.map((t) => `${t.repo} ${t.ref}`)).toEqual([`core refs/heads/${CACHE}`, 'utils refs/heads/feature/S3-705']);
      expect(textOf(page.all('[role=dialog] h1')[0])).toBe('Push · 2 ticket mostrati');
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      await page.click(toolbar(page, 'fetch'));
      expect(api.runs.at(-1)!.targets.map((t) => t.repo)).toEqual(['core', 'docs', 'utils']);
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      // Nulla da ricevere tra quelli mostrati: un elenco vuoto varrebbe per tutto il workspace.
      expect((toolbar(page, 'pull') as HTMLButtonElement).disabled).toBe(true);
      await page.type('.filter input', 's3-9');
      expect(textOf(toolbar(page, 'push'))).toBe('Push di 1 mostrato 1');
    });

    it('tolto il segno "concluso", finché il branch non si rilegge non si afferma nulla', async () => {
      const sha = SHA;
      api.list[0]!.done = { '/progetti/w1/core': { 'refs/heads/hotfix/S3-690': sha } };
      // Così lo manda il server quando è segnato: senza cercare il commit simile.
      api.ticketsBy.set('w1', [ticket('S3-690', [inRepo('core', branch('hotfix/S3-690', { gone: true, state: 'done', missing: 2 })), inRepo('utils', branch('hotfix/S3-690'))])]);
      const page = await open();
      const release = api.hold('tickets:w1');
      await page.click(page.byText('button', 'Togli il segno'));
      const note = () => textOf(branches(page, 'S3-690')[0]!.querySelector('.note'));
      expect(note()).toContain('Cerco questi commit in develop');
      expect(note()).not.toContain('non c’è traccia');
      api.ticketsBy.set('w1', [ticket('S3-690', [inRepo('core', branch('hotfix/S3-690', { gone: true, state: 'check', missing: 2, hint: 'c'.repeat(40) }))])]);
      release();
      await vi.waitFor(async () => { await page.settle(); expect(note()).toContain('cccccccc'); }, 4_000);
    });

    it('un nome di branch ostile resta testo', async () => {
      const name = 'feature/S3-1-<img/src=x/onerror=alert(1)>';
      api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('core', branch(name))])]);
      const page = await open();
      expect(textOf(branches(page, 'S3-1')[0])).toContain(name);
      expect(page.all('img').length).toBe(0);
    });

    it('finché i ticket non arrivano si vedono degli scheletri; se non si leggono si dice perché e si riprova', async () => {
      const release = api.hold('tickets:w1');
      api.errors.set('tickets:w1', new ApiError('L\'espressione dei ticket non è valida', 400, 'invalid'));
      const page = await render(Overview, api);
      expect(page.all('.waiting .bone').length).toBeGreaterThan(3);
      release();
      await vi.waitFor(async () => { await page.settle(); expect(textOf(page.el)).toContain('L\'espressione dei ticket non è valida'); });
      api.errors.clear();
      api.ticketsBy.set('w1', [ticket('S3-704', [inRepo('core', branch(CACHE))])]);
      await page.click(page.byText('button', 'Riprova'));
      expect(branches(page, 'S3-704').length).toBe(1);
    });

    it('la vista scelta si ricorda', async () => {
      const page = await open();
      await page.click(page.all('[role=radiogroup] input')[0]!);
      expect(page.all('table').length).toBe(1);
      await vi.waitFor(() => expect(api.saved).toMatchObject({ workspaces: { w1: { view: 'repos' } } }));
    });
  });
});
