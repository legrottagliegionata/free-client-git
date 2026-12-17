// Misura i tempi di GitWorkspaces su un workspace vero: node scripts/measure.mjs <folder> [--port N]
// Prima serve "pnpm build". Fa solo letture, e la configurazione sta in una cartella temporanea: i repository e le impostazioni dell'utente non cambiano.
// Di ogni tempo stampa la mediana di 5 giri; ogni giro parte da un server nuovo, senza nulla di già calcolato. Non scrive nomi di repository né di branch.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const RUNS = 5;
const START_MS = 15_000;
const ANSWER_MS = 60_000;
const STOP_MS = 8_000;
const TOTAL_MS = 10 * 60_000;
const ID = 'measure';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: 'string', default: '5190' } } });
const folder = resolve(positionals[0] ?? '');
const port = Number(values.port);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'cli.js');
if (positionals.length !== 1 || !existsSync(folder) || !Number.isInteger(port)) { console.error('Uso: node scripts/measure.mjs <folder> [--port N]'); process.exit(1); }
if (!existsSync(cli)) { console.error('Manca la build: esegui prima pnpm build.'); process.exit(1); }

const base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-measure-')));
let homes = 0;
let running = null;

/** trace: cartella in cui ogni processo git lascia un file. */
async function start(trace) {
  const home = join(base, `home-${++homes}`);
  mkdirSync(home);
  const workspace = { id: ID, name: ID, roots: [folder], excluded: [], extra: [], order: [], favorites: [], ticketPattern: '[A-Z][A-Z0-9]+-\\d+', integration: {}, done: {}, autoFetchMinutes: null };
  writeFileSync(join(home, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [workspace] }));
  const child = spawn(process.execPath, [cli, '--no-open', '--port', String(port)], { cwd: home, env: { ...process.env, GITWORKSPACES_HOME: home, ...(trace ? { GIT_TRACE2_EVENT: trace } : {}) }, stdio: ['ignore', 'pipe', 'inherit'] });
  running = child;
  let output = '';
  const address = await new Promise((ok, ko) => {
    const timer = setTimeout(() => ko(new Error('Il server non si è avviato in tempo')), START_MS);
    child.stdout.on('data', (data) => { output += data; const found = /http:\S+#c=\S+/.exec(output); if (found) { clearTimeout(timer); ok(new URL(found[0])); } });
    child.once('exit', () => { clearTimeout(timer); ko(new Error('Il server si è chiuso da solo')); });
  });
  const request = (path, init) => fetch(address.origin + path, { ...init, signal: AbortSignal.timeout(ANSWER_MS) });
  const session = await (await request('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: address.hash.slice(3) }) })).json();
  const get = async (path) => {
    const response = await request(path, { headers: { 'x-gitworkspaces-token': session.token } });
    if (!response.ok) throw new Error(`Risposta ${response.status}: ${await response.text()}`);
    return response;
  };
  return { json: async (path) => (await get(path)).json(), stream: async (path) => (await get(path)).body };
}

async function stop() {
  const child = running;
  running = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // Con le buone: così il server ferma anche i suoi processi git.
  child.kill('SIGINT');
  const timer = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
  await once(child, 'exit');
  clearTimeout(timer);
}

/** Legge lo stato come lo riceve la finestra, una riga alla volta. */
async function readStatuses(server, query = '') {
  const lines = [];
  let first = 0;
  let rest = '';
  const decoder = new TextDecoder();
  for await (const chunk of await server.stream(`/api/status?ws=${ID}${query}`)) {
    first ||= performance.now();
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop();
    for (const line of parts) if (line) lines.push(JSON.parse(line));
  }
  return { first, lines };
}

const packedSize = (repo) => {
  const packs = join(repo.path, '.git', 'objects', 'pack');
  return existsSync(packs) ? readdirSync(packs).reduce((sum, name) => sum + (statSync(join(packs, name), { throwIfNoEntry: false })?.size ?? 0), 0) : 0;
};

const times = new Map();
const note = (name, ms) => times.set(name, [...(times.get(name) ?? []), ms]);
const timed = async (name, work) => { const from = performance.now(); const result = await work(); note(name, performance.now() - from); return result; };

/** Ciò che fa la finestra quando apre il workspace, nello stesso ordine. */
async function open(server) {
  const from = performance.now();
  await server.json('/api/workspaces');
  const repos = await server.json(`/api/repos?ws=${ID}`);
  const listed = performance.now();
  if (repos.length === 0) throw new Error('In questa cartella non ci sono repository');
  const { first, lines } = await readStatuses(server);
  const ended = performance.now();
  return { repos, lines, times: { 'elenco dei repository': listed - from, 'prima riga con lo stato': first - from, 'stato di tutti': ended - from } };
}

async function main() {
  let seen;
  for (let run = 0; run < RUNS; run++) {
    const server = await start();
    const opened = await open(server);
    for (const [name, ms] of Object.entries(opened.times)) note(name, ms);
    const tickets = await timed('ticket, primo calcolo', () => server.json(`/api/tickets?ws=${ID}`));
    // Senza "changed" il server rilegge ogni repository: è ciò che succede riaprendo GitWorkspaces, con i conteggi già salvati.
    await timed('ticket, letture successive', () => server.json(`/api/tickets?ws=${ID}`));
    const largest = opened.repos.filter((r) => r.main === null).sort((a, b) => packedSize(b) - packedSize(a))[0];
    await timed('grafo del repository più grande', () => server.json(`/api/log?ws=${ID}&repo=${largest.id}`));
    seen = { ...opened, tickets };
    await stop();
  }

  // I processi si contano a parte, perché tenerne traccia costa tempo. Gli eventi si simulano con le richieste che fa la finestra quando li riceve.
  const trace = join(base, 'trace');
  mkdirSync(trace);
  const server = await start(trace);
  const { repos } = await open(server);
  await server.json(`/api/tickets?ws=${ID}`);
  const family = (root) => repos.filter((r) => r.main === root.id).map((r) => r.id);
  const root = repos.filter((r) => r.main === null).sort((a, b) => family(b).length - family(a).length)[0];
  const others = family(root);
  const count = async (work) => { const before = readdirSync(trace).length; await work(); return readdirSync(trace).length - before; };
  const index = await count(() => readStatuses(server, `&repo=${root.id}`));
  const refs = await count(async () => {
    await readStatuses(server, `&repo=${root.id}&shared=${others.join()}`);
    await server.json(`/api/tickets?ws=${ID}&changed=${[root.id, ...others].join()}`);
  });
  await stop();

  const branches = seen.tickets.flatMap((t) => t.groups).flatMap((g) => g.branches);
  const linked = seen.repos.filter((r) => r.main !== null).length;
  console.log(`${seen.repos.length - linked} repository, ${linked} worktree, ${branches.filter((b) => !b.remoteOnly).length} branch locali e ${branches.filter((b) => b.remoteOnly).length} solo remoti nei ticket, ${seen.lines.filter((l) => l.error !== undefined).length} errori`);
  console.log(`\nMediana di ${RUNS} giri (dal più rapido al più lento)`);
  const seconds = (ms) => (ms / 1000).toFixed(2).replace('.', ',');
  for (const [name, list] of times) {
    const sorted = list.toSorted((a, b) => a - b);
    console.log(`${name.padEnd(34)} ${seconds(sorted[(RUNS - 1) / 2])} s  (${seconds(sorted[0])}-${seconds(sorted.at(-1))})`);
  }
  console.log(`\nProcessi git, con la panoramica aperta, in un repository con ${others.length} worktree`);
  console.log(`${'cambia solo l\'indice'.padEnd(34)} ${index}`);
  console.log(`${'cambiano i riferimenti'.padEnd(34)} ${refs}`);
}

async function finish(code, problem) {
  if (problem) console.error(problem);
  await stop();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void finish(130));
setTimeout(() => void finish(1, 'Le misure hanno superato il tempo massimo'), TOTAL_MS).unref();
try { await main(); } catch (error) { await finish(1, error instanceof Error ? error.message : error); }
await finish(0);
