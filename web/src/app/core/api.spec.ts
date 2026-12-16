import { TestBed } from '@angular/core/testing';
import { Api, ApiError } from './api';

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

/** Risposta che arriva a pezzi scelti dal test. */
function pieces(...chunks: (string | Uint8Array)[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  }));
}

describe('Api', () => {
  const server = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
  let api: Api;

  beforeEach(() => {
    localStorage.clear();
    history.replaceState(null, '', '/');
    server.mockReset();
    vi.stubGlobal('fetch', server);
    api = TestBed.inject(Api);
  });
  afterEach(() => vi.unstubAllGlobals());

  const collect = async <T>(lines: AsyncIterable<T>) => { const all: T[] = []; for await (const line of lines) all.push(line); return all; };
  const header = (call: number) => (server.mock.calls[call]![1].headers as Record<string, string>)['x-gitworkspaces-token'];

  it('scambia il codice dell\'indirizzo con il token, lo toglie subito e vince sul token salvato', async () => {
    localStorage.setItem('gitworkspaces-token', 'vecchio');
    history.replaceState(null, '', '/#c=monouso');
    let address = '';
    server.mockImplementation(async (path) => { if (path === '/api/session') address = location.href; return reply(path === '/api/session' ? { token: 'nuovo' } : []); });
    await api.openSession();
    expect(address).not.toContain('monouso');
    expect(JSON.parse(server.mock.calls[0]![1].body as string)).toEqual({ code: 'monouso' });
    expect(localStorage.getItem('gitworkspaces-token')).toBe('nuovo');
    await api.workspaces();
    expect(header(1)).toBe('nuovo');
    expect(api.expired()).toBe(false);
  });

  it('con un codice scaduto usa il token salvato; senza token la sessione risulta scaduta', async () => {
    server.mockImplementation(async () => reply({ error: 'Codice non valido o scaduto' }, 401));
    history.replaceState(null, '', '/#c=scaduto');
    localStorage.setItem('gitworkspaces-token', 'salvato');
    await api.openSession();
    expect(api.expired()).toBe(false);
    localStorage.clear();
    await api.openSession();
    expect(api.expired()).toBe(true);
  });

  it('un 401 segna la sessione come scaduta', async () => {
    server.mockResolvedValue(reply({ error: 'Token mancante o non valido' }, 401));
    await expect(api.workspaces()).rejects.toMatchObject({ status: 401 });
    expect(api.expired()).toBe(true);
  });

  it('porta messaggio e codice del server, e distingue un server che non risponde', async () => {
    server.mockResolvedValueOnce(reply({ error: 'Indica una cartella', code: 'invalid' }, 400));
    await expect(api.propose('')).rejects.toMatchObject({ message: 'Indica una cartella', status: 400, code: 'invalid' });
    server.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const error = await api.workspaces().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0 });
  });

  it('legge le righe anche se arrivano spezzate, in mezzo a una lettera accentata', async () => {
    const bytes = new TextEncoder().encode('{"id":"a"}\n{"id":"è"}\n');
    const cut = bytes.indexOf(0xc3) + 1;
    server.mockResolvedValue(pieces(bytes.slice(0, cut), bytes.slice(cut)));
    expect(await collect(api.status('w1'))).toEqual([{ id: 'a' }, { id: 'è' }]);
    expect(server.mock.calls[0]![0]).toBe('/api/status?ws=w1');
  });

  it('una risposta interrotta a metà riga è un errore, non una riga in meno', async () => {
    server.mockResolvedValue(pieces('{"id":"a"}\n{"id":'));
    await expect(collect(api.status('w1'))).rejects.toMatchObject({ status: 0 });
  });

  it('chi smette di leggere chiude la risposta', async () => {
    const cancelled = vi.fn();
    server.mockResolvedValue(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"alive"}\n')); }, cancel: cancelled })));
    for await (const line of api.events(new AbortController().signal)) { expect(line.type).toBe('alive'); break; }
    expect(cancelled).toHaveBeenCalled();
  });

  it('codifica i parametri', async () => {
    server.mockResolvedValue(reply({}));
    await api.diff('w 1', 'r', { path: 'a&b=c/è.txt' }, { staged: true });
    const query = new URL(server.mock.calls[0]![0], 'http://x').searchParams;
    expect([query.get('ws'), query.get('path'), query.get('staged'), query.has('old')]).toEqual(['w 1', 'a&b=c/è.txt', 'true', false]);
  });
});
