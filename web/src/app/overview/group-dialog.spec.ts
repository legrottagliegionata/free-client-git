import { Component, inject } from '@angular/core';
import type { GroupAction, GroupTarget } from '../../../../shared/api';
import { ApiError } from '../core/api';
import { StatusBar } from '../shell/status-bar';
import { FakeApi, groupRow, repo, status, workspace } from '../testing/fake-api';
import { cleanup, render, textOf, type Page } from '../testing/render';
import { GroupDialog } from './group-dialog';

@Component({ imports: [StatusBar], template: `<button type="button" class="from">Azione</button><app-status-bar />` })
class Host {
  readonly dialog = inject(GroupDialog);
}

const WARNING = 'Mai inviato: il push crea origin/feature/nuovo';

describe('GroupDialog', () => {
  let api: FakeApi;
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
  const confirm = (page: Page<Host>) => page.all('[role=dialog] .dialog-foot .primary')[0] as HTMLButtonElement;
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
  afterEach(cleanup);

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
    expect(page.all('app-status-bar button').length).toBe(0);
  });

  it('un\'operazione già in corso quando si ricarica la pagina si ritrova e si annulla', async () => {
    api.jobList = [{ id: 'vecchio', kind: 'group-fetch', repos: ['a', 'b'], started: Date.now() - 65_000 }];
    const page = await render(Host, api);
    await page.click(page.byText('app-status-bar button', 'Fetch di 2 repository'));
    expect(textOf(box(page))).toContain('In corso da 1 minuto');
    await page.click(page.byText('[role=dialog] button', 'Annulla'));
    expect(api.count('cancel')).toBe(1);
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
