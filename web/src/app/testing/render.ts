import type { Type } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Api } from '../core/api';
import { Store } from '../core/store';
import { QUIET_MS } from '../ui/phase-guard';
import type { FakeApi } from './fake-api';

/** jsdom non calcola le dimensioni: si osserva una volta sola, con le misure decise dal test. */
class OnceResizeObserver {
  constructor(private readonly callback: () => void) {}
  observe(): void { this.callback(); }
  unobserve(): void {}
  disconnect(): void {}
}

export interface Page<T> {
  store: Store;
  fixture: ComponentFixture<T>;
  el: HTMLElement;
  all(selector: string): HTMLElement[];
  byText(selector: string, text: string): HTMLElement;
  type(selector: string, text: string): Promise<void>;
  click(target: HTMLElement): Promise<void>;
  key(target: EventTarget, init: KeyboardEventInit): Promise<KeyboardEvent>;
  settle(): Promise<void>;
}

/** Testo come lo legge una persona: gli elementi vicini, che lo stile tiene distanti, sono separati da uno spazio. */
export function textOf(node: Node | null | undefined): string {
  if (!node) return '';
  const text = node.nodeType === Node.TEXT_NODE ? node.textContent ?? '' : [...node.childNodes].map(textOf).join(' ');
  return text.replace(/\s+/g, ' ').trim();
}

/** Contatori dentro un elemento: che cosa contano, e quanto. */
export const countersOf = (element: HTMLElement | undefined): string[] =>
  [...element?.querySelectorAll<HTMLElement>('app-badge[data-kind]') ?? []].map((badge) => `${badge.dataset['kind']} ${textOf(badge)}`);

export async function render<T>(component: Type<T>, api: FakeApi, providers: unknown[] = []): Promise<Page<T>> {
  vi.stubGlobal('ResizeObserver', OnceResizeObserver);
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({ providers: [{ provide: Api, useValue: api }, { provide: QUIET_MS, useValue: 0 }, ...providers as []] });
  const store = TestBed.inject(Store);
  await store.start();
  const fixture = TestBed.createComponent(component);
  document.body.append(fixture.nativeElement);
  const settle = async () => {
    for (let n = 0; n < 3; n++) { await new Promise((ok) => setTimeout(ok)); await fixture.whenStable(); }
  };
  await settle();
  // I dialoghi e i menù stanno fuori dal componente.
  const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
  return {
    store, fixture, el: fixture.nativeElement as HTMLElement, all, settle,
    byText(selector, text) {
      const found = all(selector).find((e) => textOf(e).includes(text) || e.getAttribute('aria-label')?.includes(text));
      if (!found) throw new Error(`Nessun elemento ${selector} con "${text}"`);
      return found;
    },
    async type(selector, text) {
      const field = all(selector)[0] as HTMLInputElement;
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
    },
    async click(target) { target.click(); await settle(); },
    async key(target, init) {
      const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      await settle();
      return event;
    },
  };
}

/** jsdom conta il tempo degli eventi da un altro inizio: qui vale quello di performance, come nel browser. */
export function dated<T extends Event>(event: T, ago = 0): T { Object.defineProperty(event, 'timeStamp', { value: performance.now() - ago }); return event; }

export function cleanup(): void {
  TestBed.resetTestingModule();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}
