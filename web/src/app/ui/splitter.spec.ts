import { Component, signal } from '@angular/core';
import { FakeApi } from '../testing/fake-api';
import { cleanup, render } from '../testing/render';
import { Splitter } from './splitter';

@Component({ imports: [Splitter], template: `<app-splitter direction="vertical" label="Prova" [value]="value()" [min]="100" [max]="500" (moved)="moved($event)" />` })
class Host {
  readonly value = signal(300);
  readonly seen: (number | null)[] = [];
  moved(value: number | null): void { this.seen.push(value); this.value.set(value ?? 300); }
}

describe('app-splitter', () => {
  afterEach(cleanup);
  const pointer = (type: string, clientX: number) => Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1 });

  it('trascinando cambia la misura entro i limiti, e solo finché si tiene premuto', async () => {
    const page = await render(Host, new FakeApi());
    const splitter = page.all('app-splitter')[0]!;
    const drag = (type: string, x: number) => splitter.dispatchEvent(pointer(type, x));
    drag('pointermove', 10);
    drag('pointerdown', 600); drag('pointermove', 550); await page.settle();
    expect(splitter.getAttribute('aria-valuenow')).toBe('350');
    drag('pointermove', 100); await page.settle();
    drag('pointermove', 1000); await page.settle();
    drag('pointerup', 1000); drag('pointermove', 600);
    expect(page.fixture.componentInstance.seen).toEqual([350, 500, 100]);
    splitter.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(page.fixture.componentInstance.seen.at(-1)).toBeNull();
  });
});
