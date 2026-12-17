import { Component, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Hint } from './hint';
import { SearchField } from './search-field';
import { Segments, type Segment } from './segments';

@Component({
  imports: [Hint, SearchField, Segments],
  template: `
    <button appHint="Rileggi tutto" aria-label="Rileggi tutto">x</button>
    <app-search-field label="Filtra" shortcut="⌘T" [(value)]="text" />
    <app-segments label="Vista" [options]="options" [(value)]="view" />
  `,
})
class Host {
  readonly text = signal('');
  readonly view = signal('tickets');
  readonly options: Segment[] = [{ key: 'repos', label: 'Repository', icon: 'repo' }, { key: 'tickets', label: 'Ticket', count: 3 }];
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
  afterEach(() => { vi.useRealTimers(); TestBed.resetTestingModule(); document.body.replaceChildren(); });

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
  });
});
