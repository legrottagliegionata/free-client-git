import { By } from '@angular/platform-browser';
import { Hint } from '../ui/hint';
import { FakeApi, repo, status, workspace } from '../testing/fake-api';
import { cleanup, render, textOf } from '../testing/render';
import { RepoTabs } from './repo-tabs';

describe('RepoTabs', () => {
  let api: FakeApi;
  beforeEach(() => {
    api = new FakeApi();
    api.add(workspace('w1'), [
      repo('core'),
      repo('core-wt', { main: 'core' }),
      repo('p1', { name: 'portal', folder: 'portal', path: '/progetti/s2/portal' }),
      repo('p2', { name: 'portal', folder: 'smi/portal', path: '/progetti/s2/smi/portal' }),
    ], [status('core', { ahead: 1 }), status('core-wt', { branch: 'feature/S3-704-cache' }), status('p1'), status('p2')]);
    api.saved = { workspaces: { w1: { tabs: ['core', 'core-wt', 'p1', 'p2'], active: 'core' } } };
  });
  afterEach(cleanup);

  it('la Panoramica è sempre la prima e non si chiude; un worktree si riconosce dal branch', async () => {
    const page = await render(RepoTabs, api);
    expect(page.all('[role=tab]').map(textOf)).toEqual(['Panoramica', 'core', 'core S3-704-cache', 'portal s2', 'portal smi']);
    // Il branch intero e i numeri, che nella tab non si vedono, restano nel nome accessibile.
    expect(page.all('[role=tab]').slice(1, 3).map((t) => t.getAttribute('aria-label'))).toEqual(['core, 1 commit da inviare', 'core feature/S3-704-cache']);
    expect(page.all('button[aria-label^=Chiudi]').length).toBe(4);
    expect(page.all('[role=tab] button').length).toBe(0);
  });

  it('il pulsante di chiusura e Canc chiudono la tab e il fuoco resta tra le tab', async () => {
    const page = await render(RepoTabs, api);
    await page.click(page.all('button[aria-label^=Chiudi]')[0]!);
    expect(page.store.tabs()).toEqual(['core-wt', 'p1', 'p2']);
    const active = page.all('[role=tab][aria-selected=true]')[0]!;
    expect(textOf(active)).toContain('S3-704');
    active.focus();
    await page.key(active, { key: 'Delete' });
    expect(page.store.tabs()).toEqual(['p1', 'p2']);
    expect(document.activeElement).toBe(page.all('[role=tab][aria-selected=true]')[0]);
  });

  it('della tab attiva si porta in vista tutto, pulsante di chiusura compreso; la Panoramica non scorre', async () => {
    const shown: Element[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: Element) { shown.push(this); } });
    try {
      const page = await render(RepoTabs, api);
      page.store.activate('p2');
      await page.settle();
      expect(shown.at(-1)!.querySelector('button[aria-label^=Chiudi]')).not.toBeNull();
      const overview = page.all('#tab-overview')[0]!;
      expect(overview.closest('[role=tablist]')).not.toBeNull();
      expect(overview.closest('.scroller')).toBeNull();
      expect(shown.at(-1)!.closest('.scroller')).not.toBeNull();
      // Restringendo la finestra la tab attiva può uscire dalla vista senza che cambi nulla nelle tab.
      const before = shown.length;
      window.dispatchEvent(new Event('resize'));
      expect(shown.length).toBe(before + 1);
    } finally { delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView; }
  });

  it('la rotella del mouse scorre le tab; lo zoom con Ctrl e lo scorrimento orizzontale restano al browser', async () => {
    const page = await render(RepoTabs, api);
    const scroller = page.all('.scroller')[0]!;
    let left = 0;
    Object.defineProperty(scroller, 'scrollLeft', { get: () => left, set: (value: number) => { left = value; } });
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));
    expect(left).toBe(40);
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, ctrlKey: true }));
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaX: 50, deltaY: 10 }));
    expect(left).toBe(40);
  });

  it('se ci sono tab fuori vista lo si vede, e le frecce ci arrivano', async () => {
    const page = await render(RepoTabs, api);
    const arrows = () => page.all('button[aria-label^="Tab "]');
    expect(arrows()).toEqual([]);
    const scroller = page.all('.scroller')[0]!;
    let left = 0;
    Object.defineProperties(scroller, {
      scrollLeft: { get: () => left, set: (value: number) => { left = Math.max(0, Math.min(200, value)); scroller.dispatchEvent(new Event('scroll')); } },
      clientWidth: { value: 300 }, scrollWidth: { value: 500 },
    });
    scroller.dispatchEvent(new Event('scroll'));
    await page.settle();
    expect(arrows().map((b) => b.getAttribute('aria-disabled'))).toEqual(['true', null]);
    expect(scroller.className).toContain('after');
    const hinted = page.fixture.debugElement.queryAll(By.directive(Hint)).map((d) => d.nativeElement as HTMLElement);
    expect(page.all('.button.bare').filter((button) => !hinted.includes(button))).toEqual([]);
    await page.click(arrows()[1]!);
    expect(left).toBe(200);
    expect(arrows().map((b) => b.getAttribute('aria-disabled'))).toEqual([null, 'true']);
  });

  it('di una tab che comincia fuori vista non resta la x, che sembrerebbe quella della Panoramica', async () => {
    const page = await render(RepoTabs, api);
    const scroller = page.all('.scroller')[0]!;
    Object.defineProperties(scroller, { scrollLeft: { value: 70 }, clientWidth: { value: 300 }, scrollWidth: { value: 500 }, offsetLeft: { value: 40 } });
    page.all('.scroller .tab').forEach((tab, n) => Object.defineProperties(tab, { offsetLeft: { value: 40 + n * 100 }, offsetWidth: { value: 97 } }));
    scroller.dispatchEvent(new Event('scroll'));
    await page.settle();
    expect(page.all('.scroller .tab').map((tab) => tab.classList.contains('cut'))).toEqual([true, false, false, false]);
  });

  it('la barra laterale si chiude e si riapre', async () => {
    const page = await render(RepoTabs, api);
    const toggle = page.all('button[aria-expanded]')[0]!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await page.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(page.store.sidebar()).toBe(false);
  });
});
