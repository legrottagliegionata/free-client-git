import { request, type IncomingHttpHeaders } from 'node:http';

export interface Reply { status: number; headers: IncomingHttpHeaders; body: any }

export interface Api {
  token: string;
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  put(path: string, body?: unknown): Promise<Reply>;
  /** Legge una risposta a righe NDJSON fino alla fine, o finché onLine non restituisce true (poi chiude la connessione). */
  lines(path: string, body?: unknown, onLine?: (line: any) => boolean | void): Promise<any[]>;
  /** Richiesta grezza: intestazioni a piacere, token solo se richiesto. */
  raw(opts: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer; token?: boolean }): Promise<Reply>;
}

/** Client di prova di un server avviato: scambia un codice di sessione e invia il token a ogni richiesta. */
export async function api(server: { port: number; newCode(): string }): Promise<Api> {
  const send = (opts: { method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer; token?: string }): Promise<Reply> =>
    new Promise((ok, ko) => {
      const headers: Record<string, string> = { ...opts.headers };
      if (opts.token) headers['x-gitworkspaces-token'] = opts.token;
      const req = request({ host: '127.0.0.1', port: server.port, method: opts.method ?? 'GET', path: opts.path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try { body = text === '' ? undefined : JSON.parse(text); } catch { /* testo semplice */ }
          ok({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      });
      req.on('error', ko);
      req.end(opts.body);
    });

  const session = await send({
    method: 'POST', path: '/api/session', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: server.newCode() }),
  });
  if (session.status !== 200) throw new Error(`Sessione di prova rifiutata: ${session.status}`);
  const token: string = session.body.token;

  const json = (method: string, path: string, body?: unknown) =>
    send({ method, path, token, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  return {
    token,
    get: (path) => send({ path, token }),
    post: (path, body) => json('POST', path, body),
    put: (path, body) => json('PUT', path, body),
    raw: (o) => send({ method: o.method, path: o.path, headers: o.headers, body: o.body, token: o.token === false ? undefined : token }),
    lines: (path, body, onLine) =>
      new Promise((ok, ko) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = request({
          host: '127.0.0.1', port: server.port, method: payload === undefined ? 'GET' : 'POST', path,
          headers: { 'x-gitworkspaces-token': token, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
        }, (res) => {
          const found: any[] = [];
          let pending = '';
          res.setEncoding('utf8');
          res.on('data', (text: string) => {
            pending += text;
            const parts = pending.split('\n');
            pending = parts.pop()!;
            for (const part of parts.filter(Boolean)) {
              const line = JSON.parse(part);
              found.push(line);
              if (onLine?.(line) === true) { req.destroy(); ok(found); return; }
            }
          });
          res.on('end', () => ok(found));
          res.on('error', ko);
        });
        req.on('error', (error) => ko(error));
        req.end(payload);
      }),
  };
}
