import { Component, signal } from '@angular/core';
import type { DiffView as Diff } from '../../../../shared/api';
import { FakeApi } from '../testing/fake-api';
import { cleanup, dated, render, textOf, type Page } from '../testing/render';
import { QUIET_MS } from '../ui/phase-guard';
import { DiffView } from './diff-view';

const diff = (over: Partial<Diff> = {}): Diff => ({ digest: 'd', binary: false, truncated: false, hunkable: true, header: '', hunks: [{ header: '@@ -1,2 +1,2 @@ class A {', lines: [' uno', '-due', '+tre'] }, { header: '@@ -9 +9 @@', lines: ['-x', '+<b>y</b>'] }], ...over });

@Component({ imports: [DiffView], template: `<app-diff-view [diff]="diff()" path="a.txt" [subject]="subject()" [hunkAction]="action()" [busy]="busy()" [acting]="busy() && staging()" [failed]="failed()" (hunk)="chosen.push($event)" />` })
class Host {
  readonly diff = signal(diff());
  readonly subject = signal('a');
  readonly action = signal<string | null>(null);
  readonly busy = signal(false);
  readonly failed = signal(false);
  readonly staging = signal(false);
  readonly chosen: number[] = [];
}

describe('app-diff-view', () => {
  let page: Page<Host>;
  let host: Host;
  beforeEach(async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    page = await render(Host, new FakeApi());
    host = page.fixture.componentInstance;
  });
  afterEach(cleanup);
  const show = async (over: Partial<Diff>) => { host.diff.set(diff(over)); await page.settle(); return textOf(page.el); };
  const lines = () => page.all('.line').map((l) => [...l.querySelectorAll('i, b')].map(textOf).join('|') + ` ${l.querySelector('code')!.textContent}`);

  it('righe con i due numeri e il segno; ciò che viene da git resta testo', () => {
    expect(lines()).toEqual(['1|1| uno', '2||− due', '|2|+ tre', '9||− x', '|9|+ <b>y</b>']);
    expect(page.all('.hunk').map(textOf)).toEqual(['@@ -1,2 +1,2 @@ class A {', '@@ -9 +9 @@']);
    expect(page.all('app-diff-view b').length).toBe(5);
  });

  it('con un\'azione ogni blocco ha il suo pulsante, che ne dice il numero; senza, nessun pulsante', async () => {
    expect(page.all('button').length).toBe(0);
    host.action.set('Metti in stage il blocco');
    await page.settle();
    expect(page.all('button').length).toBe(2);
    await page.click(page.all('button')[1]!);
    expect(host.chosen).toEqual([1]);
  });

  it('un clic vale quante volte lo si ripete, se il blocco è quello; un tasto tenuto premuto no', async () => {
    host.action.set('Metti in stage il blocco');
    await page.settle();
    const press = (detail: number) => page.all('button')[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
    press(1);
    press(2);
    expect(host.chosen).toEqual([0, 0]);
    expect([(await page.key(page.all('button')[0]!, { key: 'Enter' })).defaultPrevented, (await page.key(page.all('button')[0]!, { key: 'Enter', repeat: true })).defaultPrevented]).toEqual([false, true]);
  });

  it('un blocco scelto mentre ne entra un altro si cerca tra quelli nuovi; mai in un altro file, né dopo un errore', async () => {
    host.action.set('Metti in stage il blocco');
    host.staging.set(true);
    await page.settle();
    const [first, second] = diff().hunks as [Diff['hunks'][number], Diff['hunks'][number]];
    const queue = async () => { await show({}); host.busy.set(true); await page.settle(); await page.click(page.all('button')[1]!); };
    await queue();
    host.diff.set(diff({ digest: 'd2', hunks: [second] }));
    host.busy.set(false);
    await page.settle();
    expect(host.chosen).toEqual([0]);
    await queue();
    host.failed.set(true);
    host.busy.set(false);
    await page.settle();
    expect(host.chosen).toEqual([0]);
    host.failed.set(false);
    await queue();
    host.subject.set('un altro file');
    host.diff.set(diff({ digest: 'd3', hunks: [second, first] }));
    host.busy.set(false);
    await page.settle();
    expect(host.chosen).toEqual([0]);
  });

  it('un clic vale se sotto il puntatore c\'è lo stesso blocco da almeno 300 ms; chi non si è mosso vale subito', async () => {
    cleanup();
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    page = await render(Host, new FakeApi(), [{ provide: QUIET_MS, useValue: 500 }]);
    host = page.fixture.componentInstance;
    host.action.set('Metti in stage il blocco');
    const [uno, due] = diff().hunks as [Diff['hunks'][number], Diff['hunks'][number]];
    const third = { header: '@@ -20 +20 @@', lines: ['-k', '+j'] };
    await show({ digest: 'd2', hunks: [uno, due, third] });
    const press = (n: number, detail = 2) => { page.all('button')[n]!.dispatchEvent(dated(new MouseEvent('click', { bubbles: true, detail }))); return page.settle(); };
    await new Promise((ok) => setTimeout(ok, 350));
    // L'ultimo se ne va: gli altri sono dov'erano.
    await show({ digest: 'd3', hunks: [uno, due] });
    await press(1);
    expect(host.chosen).toEqual([1]);
    // Se ne va il primo: il secondo prende il suo posto.
    await show({ digest: 'd4', hunks: [{ ...due, header: '@@ -8 +8 @@' }] });
    await press(0);
    expect(host.chosen).toEqual([1]);
    await new Promise((ok) => setTimeout(ok, 350));
    await press(0);
    expect(host.chosen).toEqual([1, 0]);
  });

  it('mentre qualcosa è in corso i pulsanti dei blocchi si vedono ma non fanno nulla, né con il clic né con Invio', async () => {
    host.action.set('Metti in stage il blocco');
    host.busy.set(true);
    await page.settle();
    const button = page.all('button')[0]!;
    button.focus();
    await page.click(button);
    expect([button.getAttribute('aria-disabled'), host.chosen, document.activeElement === button]).toEqual(['true', [], true]);
    host.busy.set(false);
    await page.settle();
    await page.click(page.all('button')[0]!);
    expect([page.all('button')[0]!.hasAttribute('aria-disabled'), host.chosen]).toEqual([false, [0]]);
  });

  it('se i blocchi non si possono scegliere i pulsanti non ci sono e si legge perché', async () => {
    host.action.set('Metti in stage il blocco');
    const text = await show({ hunkable: false });
    expect([page.all('button').length, text.includes('solo per intero')]).toEqual([0, true]);
  });

  it.each([
    ['binario', { binary: true, hunks: [] }, 'File binario'],
    ['rinominato', { hunks: [], header: 'diff --git a/a b/b\nrename from a\nrename to b' }, 'Cambia solo il nome Prima si chiamava a.'],
    ['rinominato e reso eseguibile', { hunks: [], header: 'diff --git a/a b/b\nold mode 100644\nnew mode 100755\nsimilarity index 100%\nrename from a\nrename to b' }, 'Cambiano nome e permessi Prima si chiamava a. Il file è diventato eseguibile.'],
    ['permessi', { hunks: [], header: 'diff --git a/a b/a\nold mode 100644\nnew mode 100755' }, 'Cambiano solo i permessi Il file è diventato eseguibile.'],
    ['nuovo e vuoto', { hunks: [], header: 'diff --git a/a b/a\nnew file mode 100644' }, 'File nuovo e vuoto'],
    ['uguale', { hunks: [] }, 'Nessuna differenza'],
  ])('un file %s ha un testo chiaro', async (_, over, expected) => { expect(await show(over)).toContain(expected); });

  it('se manca una parte lo dice sopra quella che c\'è', async () => {
    expect(await show({ truncated: true, hunkable: false })).toContain('Differenze troppo grandi: qui c’è solo la prima parte, 5 righe.');
    expect(page.all('.line').length).toBe(5);
  });

  it('di 10.000 righe ne disegna poche, e rileggendo lo stesso file la posizione resta', async () => {
    const long = (last: string) => ({ hunks: [{ header: '@@ -0,0 +1,10000 @@', lines: [...Array.from({ length: 9999 }, (_, n) => `+riga ${n}`), last] }] });
    await show(long('+fine'));
    const scroller = page.all('.scroller')[0]!;
    scroller.scrollTop = 100_000;
    scroller.dispatchEvent(new Event('scroll'));
    await page.settle();
    expect(lines().length).toBeLessThan(80);
    expect(lines()).toContain('|5001|+ riga 5000');
    await show({ ...long('+altra fine'), digest: 'e' });
    expect(scroller.scrollTop).toBe(100_000);
    host.subject.set('b');
    await show(long('+fine'));
    expect([scroller.scrollTop, lines()[0]]).toEqual([0, '|1|+ riga 0']);
  });
});
