import { TestBed } from '@angular/core/testing';
import { FakeApi, repo, workspace } from '../testing/fake-api';
import { cleanup } from '../testing/render';
import { Api, ApiError } from './api';
import { Drafts, MAX_DRAFT } from './drafts';

describe('bozze dei messaggi', () => {
  let api: FakeApi;
  const HEAD = 'a'.repeat(40);
  const open = (): Drafts => TestBed.runInInjectionContext(() => new Drafts());
  /** Ciò che fa il browser quando la finestra si chiude o si ricarica. */
  const hide = () => window.dispatchEvent(new Event('pagehide'));
  const saved = () => Object.values(Object.values((api.saved['drafts'] ?? {}) as Record<string, Record<string, { text: string }>>)[0] ?? {}).map((d) => d.text).sort();

  beforeEach(() => {
    vi.useFakeTimers();
    api = new FakeApi();
    api.add(workspace('w1'), [repo('a')]);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: Api, useValue: api }] });
  });
  afterEach(() => { vi.useRealTimers(); sessionStorage.clear(); cleanup(); });
  const saving = () => vi.advanceTimersByTimeAsync(500);

  it('una bozza si salva da sola e si ritrova dopo un riavvio', async () => {
    open().write('a', { text: 'feat: uno' });
    await saving();
    sessionStorage.clear(); // un'altra sessione del browser
    const next = open();
    await next.refresh();
    expect(next.of('a').text).toBe('feat: uno');
  });

  it('prima di un commit la bozza si salva subito: se la finestra si chiude, il server la sa riconoscere', async () => {
    const drafts = open();
    drafts.write('a', { text: 'feat: uno', branch: 'x' });
    drafts.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(saved()).toEqual(['feat: uno']);
    hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.count('saveUi')).toBe(1);
  });

  it('ricaricando prima del salvataggio non si perde nulla, e resta la bozza della stessa finestra', async () => {
    const first = open();
    first.write('a', { text: 'feat: uno' });
    hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionStorage.length).toBe(1); // il nome della finestra passa alla pagina ricaricata
    const next = open();
    await next.refresh();
    next.write('a', { text: 'feat: uno e due' });
    await saving();
    expect(saved()).toEqual(['feat: uno e due']);
  });

  it('due finestre sullo stesso repository non si cancellano la bozza', async () => {
    const [one, two] = [open(), open()];
    one.write('a', { text: 'della prima' });
    await saving();
    two.write('a', { text: 'della seconda' });
    await saving();
    one.write('a', { text: 'della prima, ancora' });
    await saving();
    expect(saved()).toEqual(['della prima, ancora', 'della seconda']);
    await two.refresh();
    expect([two.of('a').text, two.other('a')?.text]).toEqual(['della seconda', 'della prima, ancora']);
    // Scambiandole non se ne perde nessuna.
    two.takeOther('a');
    await saving();
    expect([two.of('a').text, two.other('a')?.text]).toEqual(['della prima, ancora', 'della seconda']);
    expect(saved()).toContain('della seconda');
  });

  it('la bozza di una finestra chiusa passa a chi continua a scriverla, senza copie', async () => {
    open().write('a', { text: 'feat: uno' });
    await saving();
    const next = open();
    await next.refresh();
    next.write('a', { text: 'feat: uno, finita' });
    await saving();
    expect([saved(), next.other('a')]).toEqual([['feat: uno, finita'], null]);
  });

  it('un testo che arriva da un\'altra finestra non cambia ciò che qui si sta scrivendo, né un campo che si è svuotato', async () => {
    const [one, two] = [open(), open()];
    two.write('a', { text: 'mio' });
    one.write('a', { text: 'suo' });
    await saving();
    await two.refresh();
    expect(two.of('a').text).toBe('mio');
    two.write('a', { text: '' });
    await saving();
    await two.refresh();
    expect([two.of('a').text, two.other('a')?.text, saved()]).toEqual(['', 'suo', ['suo']]);
  });

  it('dopo il commit la bozza se ne va, anche dalle copie; se nel frattempo il testo è cambiato resta', async () => {
    const [one, two] = [open(), open()];
    one.write('a', { text: 'feat: uno' });
    two.write('a', { text: 'feat: uno' });
    await saving();
    await one.refresh();
    one.committed('a', 'feat: uno', false);
    await saving();
    expect([one.of('a').text, saved()]).toEqual(['', []]);
    one.write('a', { text: 'feat: due, e altro' });
    one.committed('a', 'feat: due', false);
    expect(one.of('a').text).toBe('feat: due, e altro');
  });

  it('una correzione riuscita toglie solo il proprio testo: la bozza di prima torna', async () => {
    const drafts = open();
    drafts.write('a', { text: 'feat: in lavorazione' });
    drafts.write('a', { amend: { head: HEAD, text: 'vecchio, corretto', on: true } });
    drafts.committed('a', 'vecchio, corretto', true);
    expect(drafts.of('a')).toMatchObject({ text: 'feat: in lavorazione', amend: null });
    await saving();
    expect(saved()).toEqual(['feat: in lavorazione']);
  });

  it('un salvataggio che non riesce si ripete, e si dice una volta sola', async () => {
    const drafts = open();
    api.errors.set('saveUi', new ApiError('Errore 500', 500));
    drafts.write('a', { text: 'uno' });
    await saving();
    expect(drafts.problem()).toContain('Errore 500');
    api.errors.clear();
    await vi.advanceTimersByTimeAsync(6_000);
    expect([saved(), drafts.problem()]).toEqual([['uno'], null]);
  });

  it('un testo enorme resta intero qui, ma se ne conserva solo la prima parte', async () => {
    const drafts = open();
    const text = `${'x'.repeat(MAX_DRAFT - 1)}😀 e altro`;
    drafts.write('a', { text });
    await saving();
    expect(drafts.of('a').text).toBe(text);
    expect(saved()).toEqual(['x'.repeat(MAX_DRAFT - 1)]);
  });
});
