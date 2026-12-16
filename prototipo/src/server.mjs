import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import * as git from './git.mjs';

const DEFAULT_PORT = 4810;
const ASSETS = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/lanes.js': ['lanes.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export async function startServer({ roots, depth, port }) {
  const token = randomBytes(32);
  let repos = new Map();
  let hosts;

  const authorized = (value) => {
    const given = Buffer.from(String(value ?? ''), 'hex');
    return given.length === token.length && timingSafeEqual(given, token);
  };
  const repoOf = (q) => repos.get(q.get('repo')) ?? (() => { throw new HttpError(404, 'repository sconosciuto'); })();
  const shaOf = (q) => {
    const sha = q.get('sha') ?? '';
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new HttpError(400, 'commit non valido');
    return sha;
  };

  const api = {
    async repos() {
      const list = await git.discover(roots, depth);
      repos = new Map(list.map((r) => [r.id, r]));
      const main = new Map(list.filter((r) => !r.linked).map((r) => [r.common, r.id]));
      return list.map(({ id, name, folder, path, linked, common }) => ({ id, name, folder, path, linked, main: linked ? main.get(common) ?? null : null }));
    },
    refs: (q) => git.refs(repoOf(q)),
    log: (q) => git.log(repoOf(q), {
      ref: q.get('ref'),
      skip: Math.max(0, Number.parseInt(q.get('skip') ?? '0', 10) || 0),
      limit: 300,
    }),
    commit: (q) => git.commit(repoOf(q), shaOf(q)),
    diff: (q) => git.diff(repoOf(q), shaOf(q), q.getAll('path')),
  };

  // Una riga JSON per repository, appena è pronta: l'elenco si riempie senza aspettare il più lento.
  async function streamStatus(res) {
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/x-ndjson' });
    await Promise.all([...repos.values()].map(async (repo) => {
      const line = await git.status(repo).catch((error) => ({ error: error.message }));
      if (!res.destroyed) res.write(`${JSON.stringify({ id: repo.id, ...line })}\n`);
    }));
    res.end();
  }

  async function handle(req, res) {
    // Il controllo su Host blocca il DNS rebinding, quello su Origin le richieste di altri siti.
    if (!hosts.has(req.headers.host)) throw new HttpError(403, 'host non ammesso');
    if (req.headers.origin && !hosts.has(req.headers.origin.replace(/^http:\/\//, ''))) throw new HttpError(403, 'origine non ammessa');
    if (req.method !== 'GET') throw new HttpError(405, 'sola lettura');
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');

    const asset = Object.hasOwn(ASSETS, pathname) && ASSETS[pathname];
    if (asset) {
      const body = await readFile(new URL(`../public/${asset[0]}`, import.meta.url));
      res.writeHead(200, { ...HEADERS, 'Content-Type': `${asset[1]}; charset=utf-8` }).end(body);
      return;
    }
    if (!pathname.startsWith('/api/')) throw new HttpError(404, 'non trovato');
    if (!authorized(req.headers['x-ramo-token'])) throw new HttpError(401, 'token mancante o scaduto');
    const name = pathname.slice(5);
    if (name === 'status') return streamStatus(res);
    if (!Object.hasOwn(api, name)) throw new HttpError(404, 'non trovato');
    const body = JSON.stringify(await api[name](searchParams));
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' }).end(body);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(error.code >= 400 && error.code < 500 ? error.code : 500, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  const listen = (p) => new Promise((ok, ko) => {
    server.once('error', ko);
    server.listen(p, '127.0.0.1', () => { server.off('error', ko); ok(); });
  });
  await listen(port ?? DEFAULT_PORT).catch((error) => {
    if (port !== undefined || error.code !== 'EADDRINUSE') throw error;
    return listen(0);
  });

  const actual = server.address().port;
  hosts = new Set([`localhost:${actual}`, `127.0.0.1:${actual}`]);
  // Il token sta nel frammento: il browser non lo invia al server e non finisce nei log.
  return { server, url: `http://localhost:${actual}/#${token.toString('hex')}` };
}
