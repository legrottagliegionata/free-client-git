import { Component, inject } from '@angular/core';
import type { GroupAction, GroupTarget } from '../../../../shared/api';
import { ApiError } from '../core/api';
import { StatusBar } from '../shell/status-bar';
import { branch, FakeApi, groupRow, inRepo, repo, status, ticket, workspace } from '../testing/fake-api';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { QUIET_MS } from '../ui/phase-guard';
import { GroupDialog } from './group-dialog';
import { Overview } from './overview';

@Component({ imports: [StatusBar], template: `<button type="button" class="from">Azione</button><app-status-bar />` })
class Host {
  readonly dialog = inject(GroupDialog);
}

const WARNING = 'Mai inviato: il push crea origin/feature/nuovo';

describe('GroupDialog', () => {
  let api: FakeApi;
  const until = (page: Page<unknown>, check: () => void) => vi.waitFor(async () => { await page.settle(); check(); }, 4_000);
  /** Conferma un push e se ne va senza guardarne l'esito. */
  const leaveRunning = async () => { await confirmOn(await open('push')); };
  const confirmOn = (page: Page<Host>) => page.click(confirm(page));
  const open = async (action: GroupAction, targets: GroupTarget[] = []): Promise<Page<Host>> => {
    const page = await render(Host, api);
    page.all('.from')[0]!.focus();
    page.fixture.componentInstance.dialog.open(action, targets, 'tutto il workspace');
    await page.settle();
    return page;
  };
  const box = (page: Page<Host>) => page.all('[role=dialog]')[0]!;
  const rows = (page: Page<Host>) => page.all('[role=dialog] [data-row]');
  const row = (page: Page<Host>, id: string) => rows(page).find((r) => r.dataset['row']!.startsWith(`${id}:`))!;
  const confirm = (page: Page<unknown>) => page.all('[role=dialog] .dialog-foot .primary')[0] as HTMLButtonElement;
  const check = (page: Page<Host>, id: string) => row(page, id).querySelector('input')!;

  beforeEach(() => {
    api = new FakeApi();
    const names = ['a', 'b', 'c', 'd', 'e'];
    api.add(workspace('w1'), names.map((name) => repo(name)), names.map((name) => status(name)));
    api.groupRows = [
      groupRow('a', 'feature/x', { commits: 2 }), groupRow('b', 'feature/x'),
      groupRow('c', 'feature/nuovo', { selected: false, warning: WARNING }),
      groupRow('d', 'feature/x', { selected: false, skip: 'Il branch e origin/feature/x sono divergenti: 1 commit solo qui, 2 solo sul remoto' }),
    ];
  });
  afterEach(() => { cleanup(); sessionStorage.clear(); });

  it('il dialogo parte dalle righe selezionate dal server e conferma solo quelle', async () => {
    const page = await open('push');
    expect(rows(page).map((r) => [r.dataset['row']!.split(':')[0], r.querySelector('input')?.checked ?? null])).toEqual([['a', true], ['b', true], ['c', false], ['d', null]]);
    expect(textOf(confirm(page))).toBe('Invia 2 branch in 2 repository');
    expect(textOf(row(page, 'a'))).toContain('origin/feature/x');
    expect(textOf(row(page, 'a'))).toContain('2 commit');
    await page.click(confirm(page));
    expect(api.runs).toEqual([{ action: 'push', targets: [api.groupRows[0]!.target, api.groupRows[1]!.target] }]);
  });

  it('gli avvisi e i motivi si leggono nella riga; una riga con avviso parte solo se la si aggiunge', async () => {
    const page = await open('push');
    expect(textOf(row(page, 'c'))).toContain(WARNING);
    expect(textOf(row(page, 'd'))).toContain('sono divergenti');
    await page.click(check(page, 'a'));
    await page.click(check(page, 'b'));
    expect([textOf(confirm(page)), confirm(page).disabled]).toEqual(['Nessun branch selezionato', true]);
    await page.click(check(page, 'c'));
    expect(textOf(confirm(page))).toBe('Invia 1 branch in 1 repository');
    await page.click(confirm(page));
    // Il bersaglio torna al server com'è arrivato.
    expect(api.runs[0]!.targets).toEqual([api.groupRows[2]!.target]);
  });

  it('gli esiti arrivano riga per riga, con l\'output di git per i falliti', async () => {
    const release = api.hold('result:b');
    api.outcomes.set('a', { ok: false, code: 'rejected', message: 'Il push è stato rifiutato', output: 'remote: <b>no</b>' });
    const page = await open('push');
    await page.click(confirm(page));
    expect(textOf(row(page, 'a'))).toContain('Il push è stato rifiutato');
    expect(textOf(row(page, 'b'))).toContain('In attesa');
    expect(textOf(box(page))).toContain('1 di 2');
    expect(row(page, 'a').querySelector('details')!.textContent).toContain('remote: <b>no</b>');
    expect(page.byText('[role=dialog] button', 'Annulla')).toBeTruthy();
    release();
    await page.settle();
    expect(textOf(row(page, 'b'))).toContain('Fatto');
    expect(textOf(box(page))).toContain('1 riuscito, 1 non riuscito');
  });

  it('di un push rifiutato si legge prima il motivo scritto dal remoto, poi la frase generica; il resto è nell\'output', async () => {
    const output = 'remote: Resolving deltas: 100% (3/3), done.\nremote: \nremote: Serve l\'approvazione di <b>due</b> colleghi   \nremote: Vedi S3-1\nerror: failed to push some refs';
    api.outcomes.set('a', { ok: false, code: 'rejected', message: 'Il push è stato rifiutato: leggi l\'output di git', output });
    api.outcomes.set('b', { ok: false, code: 'failed', message: 'L\'hook pre-push ha fermato il push', output: 'remote: scritto dall\'hook' });
    const page = await open('push');
    await page.click(confirm(page));
    const said = row(page, 'a').querySelector('.said')!;
    expect(textOf(said)).toBe('Il remoto risponde: Serve l\'approvazione di <b>due</b> colleghi Vedi S3-1');
    expect(said.compareDocumentPosition(row(page, 'a').querySelector('.outcome')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([row(page, 'a').querySelector('details')!.open, row(page, 'a').querySelector('pre')!.textContent]).toEqual([false, output]);
    // Un hook locale può scrivere qualunque cosa: non si attribuisce al remoto.
    expect(row(page, 'b').querySelector('.said')).toBeNull();
  });

  it('a fine esecuzione "Riprova" riguarda solo le righe fallite', async () => {
    api.outcomes.set('b', { ok: false, code: 'failed', message: 'Non riuscito' });
    const page = await open('push');
    await page.click(confirm(page));
    api.outcomes.clear();
    await page.click(page.byText('[role=dialog] button', 'Riprova'));
    // Un'anteprima nuova, non un nuovo invio dei dati di prima.
    expect(api.previews[1]).toEqual({ action: 'push', targets: [{ repo: 'b', ref: 'refs/heads/feature/x', sha: null }] });
    expect(api.runs.length).toBe(1);
    expect(rows(page).map((r) => r.dataset['row']!.split(':')[0])).toEqual(['b']);
    await page.click(confirm(page));
    expect(api.runs[1]!.targets.map((t) => t.repo)).toEqual(['b']);
    expect(textOf(box(page))).toContain('1 riuscito');
  });

  it('il fetch parte senza anteprima', async () => {
    const release = api.hold('result:c');
    const page = await open('fetch');
    expect([api.previews.length, api.runs[0]!.targets.map((t) => t.repo)]).toEqual([0, ['a', 'b', 'c', 'd', 'e']]);
    expect(textOf(box(page))).toContain('2 di 5');
    release();
    await page.settle();
    expect(textOf(box(page))).toContain('5 riusciti');
  });

  it('il pull tiene da parte i repository già aggiornati, che si possono comunque scegliere', async () => {
    api.groupRows = [groupRow('a', 'develop', { commits: 3 }), groupRow('b', 'develop', { commits: 0, selected: false })];
    const page = await open('pull');
    expect(textOf(confirm(page))).toBe('Aggiorna 1 branch in 1 repository');
    expect(textOf(box(page))).toContain('Già aggiornati all’ultimo fetch');
    await page.click(page.byText('[role=dialog] button', 'Già aggiornati'));
    await page.click(check(page, 'b'));
    expect(textOf(confirm(page))).toBe('Aggiorna 2 branch in 2 repository');
  });

  it('se l\'elenco è cambiato nel frattempo riapre l\'anteprima e dice perché', async () => {
    const page = await open('push', ['a', 'b'].map((id) => ({ repo: id, ref: 'refs/heads/feature/x', sha: null })));
    api.reposBy.set('w1', api.reposBy.get('w1')!.filter((r) => r.id !== 'b'));
    await page.click(confirm(page));
    expect(textOf(page.all('[role=dialog] [role=alert]')[0])).toContain('Un repository indicato non fa parte del workspace');
    expect(rows(page).map((r) => r.dataset['row']!.split(':')[0])).toEqual(['a']);
    expect(textOf(confirm(page))).toBe('Invia 1 branch in 1 repository');
  });

  it('senza nulla da fare lo dice; un\'anteprima che non si legge si può ripetere', async () => {
    api.errors.set('preview:push', new ApiError('Errore interno del server', 500));
    const page = await open('push');
    expect(textOf(box(page))).toContain('Errore interno del server');
    api.errors.clear();
    api.groupRows = [];
    await page.click(page.byText('[role=dialog] button', 'Riprova'));
    expect(textOf(box(page))).toContain('Niente da inviare');
    expect(confirm(page)).toBeUndefined();
  });

  it('chiudere il dialogo non ferma l\'operazione: si vede nella barra di stato, si riapre e si annulla', async () => {
    api.hold('result:b');
    const page = await open('push');
    await page.click(confirm(page));
    await page.key(document.body, { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(page.all('[role=dialog]').length).toBe(0);
    expect(document.activeElement).toBe(page.all('.from')[0]);
    const entry = page.byText('app-status-bar button', 'Push: 1 di 2');
    await page.click(entry);
    expect(textOf(row(page, 'a'))).toContain('Fatto');
    await page.click(page.byText('[role=dialog] button', 'Annulla'));
    expect(textOf(row(page, 'b'))).toContain('Operazione annullata');
    expect(textOf(box(page))).toContain('1 annullato');
    await page.click(page.byText('[role=dialog] button', 'Chiudi'));
    expect(page.all('app-status-bar .run').length).toBe(0);
  });

  describe('dopo aver ricaricato la pagina', () => {
    /** Una pagina nuova sullo stesso server: di quella di prima resta solo ciò che il browser conserva per la scheda. */
    const reload = async () => {
      const page = await render(Host, api);
      await page.settle();
      return page;
    };
    const entry = (page: Page<Host>) => page.all('app-status-bar .run button').map((b) => textOf(b) || b.getAttribute('aria-label')!);

    it('un\'azione in corso si ritrova con gli esiti già arrivati, e si annulla', async () => {
      api.hold('result:b');
      await leaveRunning();
      const page = await reload();
      expect(entry(page)[0]).toBe('Push: 1 di 2');
      await page.click(page.all('app-status-bar .run button')[0]!);
      expect(textOf(row(page, 'a'))).toContain('Fatto');
      expect(textOf(row(page, 'b'))).toContain('In attesa');
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      await until(page, () => expect(textOf(row(page, 'b'))).toContain('Operazione annullata'));
    });

    it('di un push fallito nel frattempo si vede che è fallito, e perché', async () => {
      const release = api.hold('result:b');
      api.outcomes.set('b', { ok: false, code: 'rejected', message: 'Il push è stato rifiutato', output: 'remote: Serve una revisione' });
      await leaveRunning();
      release();
      const page = await reload();
      expect(entry(page)[0]).toBe('Push: 1 non riuscito');
      await page.click(page.all('app-status-bar .run button')[0]!);
      expect(textOf(row(page, 'b'))).toContain('Serve una revisione');
      await page.click(page.byText('[role=dialog] button', 'Riprova'));
      expect(api.previews.at(-1)!.targets).toEqual([{ repo: 'b', ref: 'refs/heads/feature/x', sha: null }]);
      // Visto: ricaricando ancora non torna.
      expect(entry(await reload())).toEqual([]);
    });

    it('se il server non ne sa più nulla l\'esito è ignoto: non sembra riuscito, e si può riaprire l\'anteprima', async () => {
      api.hold('result:b');
      await leaveRunning();
      api.jobList = [];
      const page = await reload();
      expect(entry(page)[0]).toBe('Push: esito non noto');
      await page.click(page.all('app-status-bar .run button')[0]!);
      expect(textOf(box(page).querySelector('header'))).toContain('Finita: esito non noto');
      expect(box(page).querySelectorAll('.ok, .bad').length).toBe(0);
      expect(rows(page).map((r) => r.dataset['row']!.split(':')[0])).toEqual(['a', 'b']);
      expect(textOf(row(page, 'a'))).toContain('Esito non noto');
      await page.click(page.byText('[role=dialog] button', 'Riapri l’anteprima'));
      expect(api.previews.at(-1)!.targets.map((t) => t.repo)).toEqual(['a', 'b']);
    });

    it('finché l\'elenco dei repository si legge non si dice che non ci sono più', async () => {
      api.hold('result:b');
      await leaveRunning();
      const release = api.hold('repos:w1');
      const page = await reload();
      await page.click(page.all('app-status-bar .run button')[0]!);
      expect(textOf(box(page))).not.toContain('non più presente');
      release();
      await until(page, () => expect(textOf(row(page, 'a'))).toMatch(/^a feature\/x/));
    });

    it('di un\'azione cominciata dopo, da un\'altra finestra, qui non si vede nulla', async () => {
      api.jobList = [{ id: 'altrove', kind: 'group-push', repos: ['a'], started: Date.now() + 60_000, targets: [api.groupRows[0]!.target], results: [] }];
      expect(entry(await reload())).toEqual([]);
    });

    it('un\'azione già vista, o tolta dalla barra, non si ripresenta', async () => {
      const page = await open('push');
      await page.click(confirm(page));
      await page.click(page.byText('[role=dialog] button', 'Chiudi'));
      expect(entry(await reload())).toEqual([]);
      // Neanche quelle finite di altre finestre, che le hanno mostrate lì.
      expect(api.jobList.length).toBe(1);
    });

    it('un\'operazione singola che si ritrova finita ha un esito ignoto, finché non la si toglie', async () => {
      api.jobList = [{ id: 'solo', kind: 'push', repos: ['a'], started: Date.now() - 65_000 }];
      const page = await reload();
      expect(entry(page)[0]).toBe('Push di 1 repository');
      await page.click(page.all('app-status-bar .run button')[0]!);
      expect(textOf(box(page))).toContain('In corso da 1 minuto');
      api.jobList = [];
      await until(page, () => expect(textOf(box(page).querySelector('header'))).toContain('Finita: esito non noto'));
      expect(box(page).querySelectorAll('.ok').length).toBe(0);
      await page.click(page.byText('[role=dialog] button', 'Riapri l’anteprima'));
      expect(api.previews.at(-1)).toEqual({ action: 'push', targets: [{ repo: 'a', ref: null, sha: null }] });
    });
  });

  it('con la connessione persa le righe senza esito non sono fallimenti; si riprova solo a lavoro finito', async () => {
    const release = api.hold('result:b');
    const gone = api.hold('jobs:w1');
    api.cutAfter = 1;
    const page = await open('push');
    await page.click(confirm(page));
    expect(textOf(row(page, 'b'))).toContain('In attesa');
    expect(textOf(box(page))).toContain('La connessione si è interrotta');
    expect(box(page).querySelectorAll('.bad').length).toBe(0);
    expect(page.all('[role=dialog] .dialog-foot button').map(textOf)).not.toContain('Riprova');
    gone();
    api.outcomes.set('b', { ok: false, code: 'failed', message: 'Non riuscito' });
    release();
    // Il lavoro si ritrova da solo, con i suoi esiti veri.
    await until(page, () => expect(textOf(row(page, 'b'))).toContain('Non riuscito'));
    expect(textOf(box(page))).toContain('1 riuscito, 1 non riuscito');
    expect(page.byText('[role=dialog] button', 'Riprova')).toBeTruthy();
  });

  it('se si interrompe solo la risposta, gli esiti si chiedono al server anche quando la prima ricerca è già finita', async () => {
    const release = api.hold('result:b');
    api.cutAfter = 1;
    const page = await open('push');
    await until(page, () => expect(api.count('jobs:w1')).toBe(1));
    await page.settle();
    await page.click(confirm(page));
    expect(textOf(row(page, 'b'))).toContain('In attesa');
    release();
    await until(page, () => expect(textOf(box(page))).toContain('2 riusciti'));
  });

  it('se dopo la connessione persa il server non conosce più il lavoro, le righe restano "senza esito"', async () => {
    api.hold('result:b');
    const gone = api.hold('jobs:w1');
    api.cutAfter = 1;
    const page = await open('push');
    await page.click(confirm(page));
    api.jobList = [];
    gone();
    await until(page, () => expect(textOf(box(page))).toContain('1 riuscito, 1 senza esito'));
    expect(row(page, 'b').classList.contains('bad')).toBe(false);
    await page.click(page.byText('[role=dialog] button', 'Riapri l’anteprima di quello senza esito'));
    expect(api.previews.at(-1)!.targets.map((t) => t.repo)).toEqual(['b']);
  });

  it('un annullamento che non riesce si dice nella finestra, e si può ripetere', async () => {
    api.hold('result:b');
    const page = await open('push');
    await page.click(confirm(page));
    api.errors.set('cancel', new ApiError('GitWorkspaces non risponde', 0));
    const button = () => page.byText('[role=dialog] .dialog-foot button', 'Annulla');
    await page.click(button());
    expect(textOf(page.all('[role=dialog] [role=alert]')[0])).toContain('Non è stato possibile annullare');
    expect([button().getAttribute('aria-busy'), textOf(box(page))]).toEqual([null, expect.stringContaining('In corso: 1 di 2')]);
    api.errors.clear();
    const jobs = api.jobList;
    api.jobList = [];
    await page.click(button());
    expect(textOf(page.all('[role=dialog] [role=alert]')[0])).toContain('non c’è più nulla da annullare');
    expect(button().getAttribute('aria-busy')).toBeNull();
    api.jobList = jobs;
    await page.click(button());
    await until(page, () => expect(textOf(box(page))).toContain('1 annullato'));
  });

  it('il titolo di una parte chiusa dice quante righe sono selezionate', async () => {
    api.groupRows = [groupRow('a', 'develop', { commits: 3 }), groupRow('b', 'develop', { commits: 0, selected: false }), groupRow('c', 'develop', { commits: 0, selected: false })];
    const page = await open('pull');
    const fold = () => page.byText('[role=dialog] button', 'Già aggiornati');
    expect(textOf(fold())).not.toContain('selezionat');
    await page.click(fold());
    await page.click(check(page, 'b'));
    await page.click(fold());
    expect(textOf(fold())).toContain('1 selezionato');
  });

  it('un pull senza nulla da ricevere lo dice con le parole giuste', async () => {
    api.groupRows = [];
    const empty = await open('pull');
    expect(textOf(box(empty))).toContain('Niente da ricevere');
    expect(textOf(box(empty))).not.toContain('inviare');
    api.groupRows = [groupRow('b', 'develop', { commits: 0, selected: false })];
    const idle = await open('pull');
    expect(textOf(box(idle))).toContain('All’ultimo fetch erano già tutti aggiornati');
  });

  it('se chi ha aperto la finestra non c\'è più il fuoco va a un elemento vicino, non si perde', async () => {
    api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1', { state: 'ahead', ahead: 1 }))])]);
    api.groupRows = [groupRow('a', 'feature/S3-1')];
    const page = await render(Overview, api);
    await until(page, () => expect(page.all('[data-ticket] .head .small').length).toBe(1));
    const push = page.all('[data-ticket] .head .small')[0]!;
    push.focus();
    await page.click(push);
    await page.click(confirm(page));
    api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1'))])]);
    await page.store.loadTickets();
    await page.settle();
    expect(push.isConnected).toBe(false);
    await page.click(page.byText('[role=dialog] button', 'Chiudi'));
    await until(page, () => expect(document.activeElement).toBe(page.all('[data-ticket="S3-1"] .toggle')[0]));
  });

  describe('clic doppi e tasti tenuti premuti', () => {
    const GAPS = [80, 150, 250, 400];
    let shift = 0;
    // L'orologio va avanti solo con shift: il tempo che i test impiegano davvero non conta.
    const clock = () => { const from = 10_000; shift = 0; vi.spyOn(performance, 'now').mockImplementation(() => from + shift); };
    /** Nel browser la data di un evento è sullo stesso orologio di performance.now(); qui no. ago: da quanto aspettava di essere gestito. */
    const dated = <T extends Event>(event: T, ago = 0): T => { Object.defineProperty(event, 'timeStamp', { value: performance.now() - ago }); return event; };
    beforeEach(clock);

    /** La fase conta da quando si vede: si lascia passare un fotogramma prima di spostare avanti l'orologio. */
    const shown = async (page: Page<unknown>) => { await page.settle(); await new Promise((ok) => requestAnimationFrame(ok)); };
    /** Un clic come lo manda il browser; detail: quanti di fila nello stesso punto. */
    const tap = async (page: Page<unknown>, target: Element, detail: number) => {
      const init = { bubbles: true, cancelable: true, detail };
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) target.dispatchEvent(dated(new MouseEvent(type, init)));
      await shown(page);
    };
    /** Invio su un pulsante: il browser lo trasforma in un clic senza puntatore, a ogni ripetizione. */
    const enter = async (page: Page<unknown>, repeat: boolean) => {
      const target = document.activeElement!;
      const down = dated(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat }));
      if (target.dispatchEvent(down) && target instanceof HTMLButtonElement) target.click();
      await shown(page);
    };
    const guarded = async (action: GroupAction = 'push') => {
      const page = await render(Host, api, [{ provide: QUIET_MS, useValue: 500 }]);
      page.all('.from')[0]!.focus();
      page.fixture.componentInstance.dialog.open(action, [], 'tutto il workspace');
      await shown(page);
      return page;
    };
    const shade = (page: Page<unknown>) => page.all('.cdk-overlay-backdrop')[0]!;
    const buttons = (page: Page<unknown>) => page.all('[role=dialog] button');

    it('su chi apre la finestra: né lo sfondo né Esc la chiudono, e la conferma non parte', async () => {
      for (const gap of GAPS) for (const detail of [1, 2]) {
        const page = await guarded();
        shift += gap;
        await tap(page, shade(page), detail);
        document.body.dispatchEvent(dated(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true })));
        await shown(page);
        for (const button of buttons(page)) await tap(page, button, detail);
        expect([gap, detail, page.all('[role=dialog]').length, api.runs.length]).toEqual([gap, detail, 1, 0]);
        cleanup();
        clock();
      }
    }, 20_000);

    it.each([['Push della barra', '[data-action=push]'], ['Push di un ticket', '[data-ticket] .head .small']])('su %s: la finestra resta aperta e non parte nulla', async (_name, button) => {
      api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1', { state: 'ahead', ahead: 1 }))])]);
      api.groupRows = [groupRow('a', 'feature/S3-1')];
      const page = await render(Overview, api, [{ provide: QUIET_MS, useValue: 500 }]);
      await until(page, () => expect(page.all(button).length).toBe(1));
      for (const gap of GAPS) {
        const before = api.previews.length;
        await tap(page, page.all(button)[0]!, 1);
        shift += gap;
        await tap(page, shade(page), 2);
        await tap(page, confirm(page), 2);
        expect([gap, page.all('[role=dialog]').length, api.previews.length - before, api.runs.length]).toEqual([gap, 1, 1, 0]);
        shift += 600;
        await tap(page, page.byText('[role=dialog] .dialog-foot button', 'Chiudi'), 1);
        expect(page.all('[role=dialog]').length).toBe(0);
        shift += 600;
      }
    });

    it('sulla conferma: non annulla e non chiude', async () => {
      for (const gap of GAPS) for (const detail of [1, 2]) {
        api.jobList = [];
        const [release, before] = [api.hold('result:b'), api.runs.length];
        const page = await guarded();
        shift += 600;
        await tap(page, confirm(page), 1);
        shift += gap;
        for (const button of buttons(page)) await tap(page, button, detail);
        await tap(page, shade(page), detail);
        expect([gap, detail, page.all('[role=dialog]').length, api.runs.length - before, api.count('cancel')]).toEqual([gap, detail, 1, 1, 0]);
        release();
        await page.settle();
        cleanup();
        sessionStorage.clear();
        clock();
      }
    }, 20_000);

    it('su "Riprova": l\'anteprima nuova si vede, e nulla parte finché non la si conferma', async () => {
      api.outcomes.set('b', { ok: false, code: 'failed', message: 'Non riuscito' });
      const page = await guarded();
      shift += 600;
      await tap(page, confirm(page), 1);
      for (const gap of GAPS) for (const detail of [1, 2]) {
        shift += 600;
        const before = api.runs.length;
        await tap(page, page.byText('[role=dialog] button', 'Riprova'), 1);
        shift += gap;
        for (const button of buttons(page)) await tap(page, button, detail);
        expect([gap, detail, api.runs.length - before, textOf(confirm(page))]).toEqual([gap, detail, 0, 'Invia 1 branch in 1 repository']);
        shift += 600;
        await tap(page, confirm(page), 1);
        expect(api.runs.length).toBe(before + 1);
      }
    }, 20_000);

    it('tenendo premuto Invio parte una cosa sola', async () => {
      api.hold('result:b');
      const page = await guarded();
      shift += 600;
      confirm(page).focus();
      await enter(page, false);
      for (let n = 0; n < 12; n++) { shift += 60; await enter(page, true); }
      // Anche se il fuoco finisce su un pulsante: il tasto non è mai stato lasciato.
      page.byText('[role=dialog] .dialog-foot button', 'Annulla').focus();
      for (let n = 0; n < 12; n++) { shift += 60; await enter(page, true); }
      expect([api.runs.length, api.count('cancel'), page.all('[role=dialog]').length]).toEqual([1, 0, 1]);
    });

    it.each([['Push della barra', '[data-action=push]'], ['Push di un ticket', '[data-ticket] .head .small']])('tenendo premuto Invio su %s si apre la finestra e basta', async (_name, button) => {
      api.ticketsBy.set('w1', [ticket('S3-1', [inRepo('a', branch('feature/S3-1', { state: 'ahead', ahead: 1 }))])]);
      api.groupRows = [groupRow('a', 'feature/S3-1')];
      const page = await render(Overview, api, [{ provide: QUIET_MS, useValue: 500 }]);
      await until(page, () => expect(page.all(button).length).toBe(1));
      page.all(button)[0]!.focus();
      await enter(page, false);
      for (let n = 0; n < 6; n++) { shift += 60; await enter(page, true); }
      confirm(page).focus();
      for (let n = 0; n < 12; n++) { shift += 60; await enter(page, true); }
      expect([page.all('[role=dialog]').length, api.previews.length, api.runs.length]).toEqual([1, 1, 0]);
    });

    it('tenendo premuto Invio su "Riprova" si arriva all\'anteprima, e non parte nulla', async () => {
      api.outcomes.set('b', { ok: false, code: 'failed', message: 'Non riuscito' });
      const page = await guarded();
      shift += 600;
      await tap(page, confirm(page), 1);
      shift += 600;
      page.byText('[role=dialog] button', 'Riprova').focus();
      await enter(page, false);
      confirm(page).focus();
      for (let n = 0; n < 20; n++) { shift += 60; await enter(page, true); }
      expect([api.runs.length, textOf(confirm(page))]).toEqual([1, 'Invia 1 branch in 1 repository']);
    });

    it('un clic cominciato prima del cambio non vale neanche se finisce molto dopo; uno nuovo sì', async () => {
      api.hold('result:b');
      const page = await guarded();
      shift += 600;
      const stop = () => page.byText('[role=dialog] .dialog-foot button', 'Annulla');
      document.body.dispatchEvent(dated(new MouseEvent('pointerdown', { bubbles: true })));
      shift += 1;
      confirm(page).click(); // per esempio Invio, con il puntatore già premuto
      await shown(page);
      shift += 2_000;
      stop().dispatchEvent(dated(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })));
      await page.settle();
      expect(api.count('cancel')).toBe(0);
      await tap(page, stop(), 1);
      expect(api.count('cancel')).toBe(1);
    });

    it('un gesto vale per quando è stato fatto: se la pagina era occupata, anche gestito molto dopo è di prima', async () => {
      const page = await guarded();
      shift += 5_000;
      // Fatto 4,9 s fa, 100 ms dopo la comparsa dell'anteprima, e rimasto in coda.
      const init = { bubbles: true, cancelable: true, detail: 1 };
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) confirm(page).dispatchEvent(dated(new MouseEvent(type, init), 4_900));
      await shown(page);
      expect(api.runs.length).toBe(0);
      confirm(page).focus();
      const key = dated(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }), 4_900);
      confirm(page).dispatchEvent(key);
      expect(key.defaultPrevented).toBe(true);
      document.body.dispatchEvent(dated(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true })));
      await shown(page);
      await tap(page, confirm(page), 1);
      expect(api.runs.length).toBe(1);
    });

    it.each(['Chiudi', 'Chiudi la finestra'])('tenendo premuto Invio su "%s" non si preme il pulsante che aveva aperto la finestra', async (name) => {
      const page = await render(Overview, api, [{ provide: QUIET_MS, useValue: 500 }]);
      const fetch = () => page.all('[data-action=fetch]')[0]!;
      await until(page, () => expect((fetch() as HTMLButtonElement).disabled).toBe(false));
      fetch().focus();
      await tap(page, fetch(), 1);
      await until(page, () => expect(page.all('[role=dialog] .dialog-foot button').map(textOf)).toEqual(['Chiudi']));
      await shown(page);
      shift += 600;
      page.byText('[role=dialog] button', name).focus();
      await enter(page, false);
      await until(page, () => expect(document.activeElement).toBe(fetch()));
      // Il tasto resta giù a lungo, ben oltre il momento in cui si ignorano i doppi clic.
      for (let n = 0; n < 5; n++) { shift += 400; await new Promise((ok) => setTimeout(ok, 120)); await enter(page, true); }
      expect([api.runs.length, page.all('[role=dialog]').length]).toEqual([1, 0]);
      document.body.dispatchEvent(dated(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true })));
      await enter(page, false);
      expect(api.runs.length).toBe(2);
    });

    it('la conferma non sta mai dove nella fase dopo ci sono Annulla o Chiudi', async () => {
      api.hold('result:b');
      const page = await open('push');
      const foot = () => [...page.all('[role=dialog] .dialog-foot > *')].map((e) => (e.matches('.grow') ? '—' : textOf(e)));
      expect(foot()).toEqual(['Chiudi', '—', 'Invia 2 branch in 2 repository']);
      await page.click(confirm(page));
      expect(foot()).toEqual(['Chiudi', 'Annulla', '—']);
      await page.click(page.byText('[role=dialog] button', 'Annulla'));
      expect(foot()).toEqual(['Chiudi', 'Riprova quello annullato', '—']);
    });
  });

  it('il fuoco entra nel dialogo, non sul pulsante che annulla, e torna a chi lo ha aperto', async () => {
    const page = await open('push');
    expect(box(page).contains(document.activeElement)).toBe(true);
    api.hold('result:b');
    confirm(page).focus();
    await page.click(confirm(page));
    expect(box(page).contains(document.activeElement)).toBe(true);
    expect(textOf(document.activeElement)).not.toContain('Annulla');
  });
});
