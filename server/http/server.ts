import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { posix, relative, resolve, sep } from 'node:path';
import type { ServerEvent } from '../../shared/api';
import type { FolderChooser } from '../desktop';
import { GitError } from '../git/run';
import { createPresence } from '../lifetime';
import { ConfigError, openDataFolder, outside, type DataFolder } from '../workspace/config';
import { allowedHosts, createAuth, loadToken, originAllowed } from './auth';
import { createRoutes, HttpError, type Call, type InstanceOptions, type Route, type Stream } from './routes';

const TOKEN_HEADER = 'x-gitworkspaces-token';
const DEFAULT_BODY = 1024 * 1024;
const ALIVE_MS = 20_000;
// Dopo una risposta anticipata (413) si scarta il resto del corpo, ma non all'infinito.
const MAX_DISCARD = 64 * 1024 * 1024;

const PAGE = '/index.html';
/** Segnaposto in web/src/index.html, sostituito a ogni risposta. */
const NONCE_MARK = 'CSP_NONCE';
/** Come sopra: la build con cui la pagina è stata consegnata, per accorgersi di un aggiornamento. */
const BUILD_MARK = 'PAGE_BUILD';

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

const csp = (styles = "'self'") => `default-src 'none'; script-src 'self'; style-src ${styles}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; font-src 'self'; manifest-src 'self'; form-action 'none'; frame-ancestors 'none'`;

const HEADERS = {
  'Content-Security-Policy': csp(),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json; charset=utf-8',
};

export interface ServerOptions {
  port: number;
  webDir: string;
  /** Come rispondere a un altro avvio di GitWorkspaces; senza, nessuno può farsi riconoscere. */
  instance?: InstanceOptions;
  /** Finestra di sistema per scegliere una cartella: senza, l'interfaccia non mostra il pulsante. */
  chooser?: FolderChooser;
}

export interface RunningServer {
  port: number;
  /** Codice monouso per aprire una finestra; folder: cartella da proporre per nuovi workspace. */
  newCode(folder?: string): string;
  /** Finestre aperte. Quelle nascoste non ascoltano gli eventi, ma danno segni di vita. */
  windows(): number;
  jobs(): number;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function startStream(res: ServerResponse): Stream {
  res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  res.flushHeaders();
  // Il browser può essere già andato via (durante la scoperta dei repository): il flusso nasce chiuso.
  let closed = res.destroyed || (res.socket?.destroyed ?? true);
  const listeners: (() => void)[] = [];
  const close = () => { if (!closed) { closed = true; for (const l of listeners) l(); } };
  res.on('close', close);
  res.on('error', close);
  return {
    get closed() { return closed; },
    onClose(listener) { if (closed) listener(); else listeners.push(listener); },
    write(value) { if (!closed) res.write(`${JSON.stringify(value)}\n`); },
    end() { if (!closed) res.end(); },
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) return Promise.reject(new HttpError(415, 'Il corpo deve essere application/json'));
  return new Promise((ok, ko) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const fail = (error: HttpError) => {
      if (failed) return;
      failed = true;
      chunks.length = 0;
      ko(error);
    };
    // Dopo un rifiuto si scarta il resto del corpo senza tenerlo in memoria, ma non all'infinito: chiudere subito farebbe perdere la risposta.
    if (Number(req.headers['content-length'] ?? 0) > limit) fail(new HttpError(413, 'Corpo troppo grande'));
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (failed) { if (size > MAX_DISCARD) req.destroy(); return; }
      if (size > limit) { fail(new HttpError(413, 'Corpo troppo grande')); return; }
      chunks.push(chunk);
    });
    req.on('error', () => fail(new HttpError(400, 'Richiesta interrotta')));
    req.on('end', () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') { ok(undefined); return; }
      try { ok(JSON.parse(text)); } catch { fail(new HttpError(400, 'JSON non valido', 'invalid')); }
    });
  });
}

/** Elenco dei file statici letto all'avvio: si serve solo ciò che è in elenco, quindi non c'è modo di uscire dalla cartella. */
async function listFiles(webDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const root = resolve(webDir);
  try {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = resolve(entry.parentPath, entry.name);
      files.set(`/${relative(root, full).split(sep).join('/')}`, full);
    }
  } catch { /* cartella assente: l'interfaccia non è stata compilata */ }
  return files;
}

export function startServer(o: ServerOptions): Promise<RunningServer> {
  const data = openDataFolder();
  // Chi ferma il server da una richiesta deve poter scrivere anche dopo che è chiuso.
  const { instance: given } = o;
  const instance = given && { ...given, opened: outside(() => given.opened()), stop: outside(() => given.stop()) };
  return data.run(() => open({ ...o, instance }, data));
}

async function open(o: ServerOptions, data: DataFolder): Promise<RunningServer> {
  const auth = createAuth(await loadToken());
  const files = await listFiles(o.webDir);
  const clients = new Set<Stream>();
  const emit = (event: ServerEvent) => { for (const c of clients) c.write(event); };
  const closeEventClients = () => { for (const c of clients) c.end(); clients.clear(); };
  const presence = createPresence();
  const { routes, jobs, close: closeRoutes } = createRoutes({
    auth, emit, presence, closeEventClients, instance: o.instance, chooser: o.chooser,
    addEventClient(stream) {
      clients.add(stream);
      const alive: ServerEvent = { type: 'alive', build: o.instance?.build };
      stream.write(alive);
      const timer = setInterval(() => stream.write(alive), ALIVE_MS);
      timer.unref();
      stream.onClose(() => { clearInterval(timer); clients.delete(stream); });
    },
  });
  const byPath = new Map<string, Route[]>();
  for (const route of routes) byPath.set(route.path, [...(byPath.get(route.path) ?? []), route]);

  let hosts = new Set<string>();

  async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
    let file = files.get(pathname === '/' ? PAGE : pathname);
    // Un percorso senza estensione è una pagina dell'interfaccia: la gestisce il router di Angular.
    if (!file && !posix.basename(pathname).includes('.')) file = files.get(PAGE);
    if (!file) {
      if (pathname === '/') {
        res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end("L'interfaccia di GitWorkspaces non è stata compilata: esegui la build per generarla.\n");
        return;
      }
      throw new HttpError(404, 'Non trovato');
    }
    if (file === files.get(PAGE)) {
      // Angular e CDK aggiungono i propri stili mentre la pagina è aperta: li riconosce questo valore, che vale per una sola risposta.
      const nonce = randomBytes(16).toString('hex');
      const page = (await readFile(file, 'utf8')).replaceAll(NONCE_MARK, nonce).replaceAll(BUILD_MARK, () => escapeHtml(o.instance?.build ?? ''));
      res.writeHead(200, { ...HEADERS, 'Content-Security-Policy': csp(`'self' 'nonce-${nonce}'`), 'Content-Type': TYPES['.html'] });
      res.end(page);
      return;
    }
    const body = await readFile(file);
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[posix.extname(file).toLowerCase()] ?? 'application/octet-stream' });
    res.end(body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!originAllowed(hosts, req.headers.host, req.headers.origin)) throw new HttpError(403, 'Host o origine non ammessi');
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { throw new HttpError(400, 'Indirizzo non valido'); }
    const { pathname } = url;

    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET') throw new HttpError(405, 'Metodo non ammesso');
      return serveStatic(pathname, res);
    }

    const candidates = byPath.get(pathname);
    const route = candidates?.find((r) => r.method === req.method);
    // Senza token non si distingue un percorso esistente da uno inesistente.
    if (!(route?.open) && !auth.check(req.headers[TOKEN_HEADER])) throw new HttpError(401, 'Token mancante o non valido');
    if (!candidates) throw new HttpError(404, 'Non trovato');
    if (!route) throw new HttpError(405, 'Metodo non ammesso');

    const body = route.method === 'GET' ? undefined : await readBody(req, route.maxBody ?? DEFAULT_BODY);
    let streamed = false;
    const call: Call = {
      query: url.searchParams, body,
      stream() { streamed = true; return startStream(res); },
      afterReply(listener) { res.once('close', listener); },
    };
    const result = await route.handler(call);
    if (!streamed) sendJson(res, 200, result);
  }

  const server = createServer((req, res) => {
    data.run(() => handle(req, res)).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) {
        sendJson(res, error.status, error.code ? { error: error.message, code: error.code } : { error: error.message });
      } else if (error instanceof ConfigError) {
        sendJson(res, 500, { error: error.message, code: 'failed' });
      } else if (error instanceof GitError && error.code === 'invalid') {
        sendJson(res, 400, { error: error.message, code: 'invalid' });
      } else {
        // Nessun dettaglio al browser: la traccia e i percorsi restano qui.
        process.stderr.write(`Errore del server: ${error instanceof Error ? error.message : String(error)}\n`);
        sendJson(res, 500, { error: 'Errore interno del server' });
      }
    });
  });

  try {
    await new Promise<void>((ok, ko) => {
      server.once('error', ko);
      server.listen(o.port, '127.0.0.1', () => { server.off('error', ko); ok(); });
    });
  } catch (error) {
    await closeRoutes(); // altrimenti i fetch automatici continuerebbero senza server
    await data.close();
    throw error;
  }
  // Un errore dopo l'avvio non deve far cadere il processo.
  server.on('error', (error) => process.stderr.write(`Errore del server: ${error.message}\n`));
  const port = (server.address() as { port: number }).port;
  hosts = allowedHosts(port);

  return {
    port,
    newCode: (folder) => auth.newCode(folder),
    windows: () => Math.max(clients.size, presence.count()),
    jobs,
    async close() {
      await closeRoutes();
      closeEventClients();
      await new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections();
      });
      await data.close();
    },
  };
}
