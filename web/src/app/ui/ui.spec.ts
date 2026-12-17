import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { OverlayRef } from '@angular/cdk/overlay';
import { Busy } from './busy';
import { Hint } from './hint';
import { SearchField } from './search-field';
import { Segments, type Segment } from './segments';

@Component({
  imports: [Busy, Hint, SearchField, Segments],
  template: `
    <div id="near"><button [appHint]="hint()" aria-label="Rileggi tutto">x</button></div>
    <div id="far"></div>
    <form (submit)="$event.preventDefault(); done.push('submit')"><button type="submit" id="save" [appBusy]="busy()" (click)="done.push('click')">Salva</button></form>
    <app-search-field label="Filtra" shortcut="⌘T" [(value)]="text" />
    <app-segments label="Vista" [options]="options" [(value)]="view" />
  `,
})
class Host {
  readonly text = signal('');
  readonly hint = signal('Rileggi tutto');
  readonly busy = signal(false);
  readonly done: string[] = [];
  readonly view = signal('tickets');
  readonly options: Segment[] = [{ key: 'repos', label: 'Repository', icon: 'repo' }, { key: 'tickets', label: 'Ticket', count: 3, tone: 'mod' }];
}

describe('componenti condivisi', () => {
  let fixture: ComponentFixture<Host>;
  const find = <E extends HTMLElement>(selector: string) => document.body.querySelector<E>(selector);
  beforeEach(async () => {
    vi.useFakeTimers();
    fixture = TestBed.createComponent(Host);
    document.body.append(fixture.nativeElement);
    fixture.detectChanges();
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); TestBed.resetTestingModule(); document.body.replaceChildren(); });

  it('il suggerimento compare dopo un momento al passaggio del mouse, resta se ci si va sopra ed Esc lo chiude', () => {
    const button = find('button')!;
    button.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(100);
    expect(find('.hint')).toBeNull();
    vi.advanceTimersByTime(500);
    fixture.detectChanges();
    expect(find('.hint')!.textContent).toBe('Rileggi tutto');
    button.dispatchEvent(new MouseEvent('mouseleave'));
    find('.hint')!.parentElement!.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(1_000);
    expect(find('.hint')).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(find('.hint')).toBeNull();
  });

  it('il suggerimento compare subito con il fuoco da tastiera e sparisce quando il fuoco va altrove', () => {
    const button = find('button')!;
    vi.spyOn(button, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    button.focus();
    expect(find('.hint')).not.toBeNull();
    button.blur();
    expect(find('.hint')).toBeNull();
  });

  /** Come con il tasto Tab: jsdom non distingue il fuoco da tastiera. */
  const focusByKey = (button: HTMLElement) => {
    vi.spyOn(button, 'matches').mockImplementation((selector) => selector === ':focus-visible');
    button.focus();
    fixture.detectChanges();
  };

  it('finché è aperto il suggerimento segue ciò che dice il suo elemento, e si ricolloca', () => {
    focusByKey(find('button')!);
    const moved = vi.spyOn(OverlayRef.prototype, 'updatePosition');
    fixture.componentInstance.hint.set('Lettura in corso\ntre repository');
    fixture.detectChanges();
    TestBed.tick();
    expect(find('.hint')!.textContent).toBe('Lettura in corso\ntre repository');
    expect(moved).toHaveBeenCalled();
    fixture.componentInstance.hint.set('');
    fixture.detectChanges();
    expect(find('.hint')).toBeNull();
  });

  it('attivare l\'elemento da tastiera chiude il suggerimento, che non torna se il fuoco viene rimesso lì', () => {
    const button = find('button')!;
    focusByKey(button);
    button.click(); // Invio e Spazio arrivano così, senza pointerdown
    expect(find('.hint')).toBeNull();
    button.blur();
    button.focus();
    expect(find('.hint')).toBeNull();
    vi.advanceTimersByTime(1_000);
    button.blur();
    button.focus();
    expect(find('.hint')).not.toBeNull();
  });

  it('il suggerimento si chiude se scorre qualcosa che contiene il suo elemento, non se scorre altro', () => {
    focusByKey(find('button')!);
    vi.advanceTimersByTime(1_000);
    find('#far')!.dispatchEvent(new Event('scroll'));
    expect(find('.hint')).not.toBeNull();
    find('#near')!.dispatchEvent(new Event('scroll'));
    expect(find('.hint')).toBeNull();
  });

  it('lo scorrimento che porta in vista l\'elemento appena raggiunto da tastiera ricolloca il suggerimento senza chiuderlo', () => {
    focusByKey(find('button')!);
    const moved = vi.spyOn(OverlayRef.prototype, 'updatePosition');
    find('#near')!.dispatchEvent(new Event('scroll'));
    expect(moved).toHaveBeenCalledTimes(1);
    expect(find('.hint')).not.toBeNull();
  });

  it('con il suggerimento aperto dal mouse un solo Esc lo chiude e arriva al resto della pagina', () => {
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    find('button')!.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(600);
    expect(find('.hint')).not.toBeNull();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    document.body.removeEventListener('keydown', seen);
    expect([find('.hint'), seen.mock.calls.length, escape.defaultPrevented]).toEqual([null, 1, false]);
  });

  it('Esc chiude prima il suggerimento e solo alla seconda volta arriva al resto della pagina', () => {
    const heard = vi.fn();
    document.body.addEventListener('keydown', heard);
    const escape = () => find('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    focusByKey(find('button')!);
    escape();
    expect([find('.hint'), heard.mock.calls.length]).toEqual([null, 0]);
    escape();
    expect(heard).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('keydown', heard);
  });

  it('un pulsante in corso lo dice, tiene il fuoco e non fa nulla né con il clic né con Invio', () => {
    const { busy, done } = fixture.componentInstance;
    const button = find<HTMLButtonElement>('#save')!;
    button.focus();
    button.click();
    expect([done, button.getAttribute('aria-busy')]).toEqual([['click', 'submit'], null]);
    busy.set(true);
    fixture.detectChanges();
    button.click();
    expect(done).toEqual(['click', 'submit']);
    expect([button.getAttribute('aria-busy'), button.disabled, document.activeElement]).toEqual(['true', false, button]);
    busy.set(false);
    fixture.detectChanges();
    button.click();
    expect([done.length, button.getAttribute('aria-busy')]).toEqual([4, null]);
  });

  it('il campo di ricerca mostra la scorciatoia da vuoto e il pulsante per svuotarlo da pieno', () => {
    const field = find<HTMLInputElement>('input[type=search]')!;
    expect(field.getAttribute('aria-label')).toBe('Filtra');
    expect(find('kbd')!.textContent).toBe('⌘T');
    field.value = 'abc';
    field.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect([fixture.componentInstance.text(), find('kbd')]).toEqual(['abc', null]);
    find('button[aria-label="Svuota la ricerca"]')!.click();
    fixture.detectChanges();
    expect([fixture.componentInstance.text(), field.value, document.activeElement]).toEqual(['', '', field]);
  });

  it('il selettore a segmenti è un gruppo di scelte con un nome', () => {
    const group = find('[role=radiogroup]')!;
    const options = [...group.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect([group.getAttribute('aria-label'), options.map((o) => o.checked)]).toEqual(['Vista', [false, true]]);
    options[0]!.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.view()).toBe('repos');
    expect(group.querySelector('app-badge')!.getAttribute('data-tone')).toBe('mod');
  });
});
