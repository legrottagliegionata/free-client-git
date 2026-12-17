// Prova dell'interfaccia su repository finti: node scripts/demo.mjs <port> [--first-run] [--graph] [--commits <n>]
// --graph aggiunge il workspace "Prove" con i casi scomodi del grafo e dei file; --commits anche un repository con tanti commit (20000 in pochi secondi).
// Crea tutto in una cartella temporanea, con la propria configurazione di git e di GitWorkspaces, e la cancella all'uscita.
// Prima serve "pnpm build". Invio nel terminale stampa un indirizzo nuovo: il codice vale 60 secondi e una volta sola.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emptyRepository, filesRepository, longRepository, richRepository, shallowRepository, wideRepository } from './demo-history.mjs';

const port = Number(process.argv[2]);
const firstRun = process.argv.includes('--first-run');
const commits = process.argv.includes('--commits') ? Number(process.argv[process.argv.indexOf('--commits') + 1]) : 0;
const graph = process.argv.includes('--graph') || commits > 0;
const dist = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist');
if (!Number.isInteger(port) || port < 0 || !Number.isInteger(commits)) { console.error('Uso: node scripts/demo.mjs <port> [--first-run] [--graph] [--commits <n>]'); process.exit(1); }
if (!existsSync(join(dist, 'web', 'index.html'))) { console.error('Manca la build: esegui prima pnpm build.'); process.exit(1); }

const base = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-demo-')));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
process.env.GITWORKSPACES_HOME = join(base, 'home');
process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = dirname(base);
writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Anna Prova\n\temail = anna@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = develop\n[advice]\n\tdetachedHead = false\n');

const projects = join(base, 'progetti');
let hours = 400;
let files = 0;

function git(cwd, ...args) {
  const date = new Date(Date.now() - hours * 3_600_000).toISOString();
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
}

function repository(path, { remote = true, main = 'develop', commits = 4 } = {}) {
  const dir = join(projects, path);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--initial-branch', main);
  const repo = {
    dir,
    git: (...args) => git(dir, ...args),
    write(file, text) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); },
    commit(message, file = `src/file-${++files}.ts`, text = `export const valore = ${files};\n`) {
      hours -= 1;
      repo.write(file, text);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', message);
    },
    branch(name, ...messages) { git(dir, 'switch', '-c', name, main); for (const m of messages) repo.commit(m); },
    push: (...args) => git(dir, 'push', '-u', 'origin', ...args),
    /** Commit fatti da un'altra persona e già sul remoto. */
    receive(branch, ...messages) {
      const other = mkdtempSync(join(base, 'collega-'));
      git(other, 'clone', '-q', '-b', branch, repo.remote, '.');
      for (const m of messages) { writeFileSync(join(other, `collega-${++files}.ts`), `// ${m}\n`); git(other, 'add', '-A'); git(other, 'commit', '-m', m); }
      git(other, 'push');
      git(dir, 'fetch');
    },
  };
  repo.commit('Primo commit', 'README.md', `# ${path}\n`);
  for (let n = 1; n < commits; n++) repo.commit(`Aggiunge la funzione ${n}`);
  if (remote) {
    repo.remote = join(base, 'remoti', `${path.replaceAll('/', '-')}.git`);
    mkdirSync(dirname(repo.remote), { recursive: true });
    git(base, 'init', '--bare', '--initial-branch', main, repo.remote);
    git(dir, 'remote', 'add', 'origin', repo.remote);
    repo.push(main);
    git(dir, 'remote', 'set-head', 'origin', main);
  }
  return repo;
}

const CACHE = 'feature/PIA-704-cache-in-transazione';
const THEME = 'feature/PIA-712-tema-scuro';

function create() {
  const platform = (name, options) => repository(`piattaforma/${name}`, options);
  /** Un branch già sul remoto, poi qualche commit da inviare. */
  const ahead = (repo, branch, count, message) => {
    repo.branch(branch, `${message}: prima parte`);
    repo.push(branch);
    for (let n = 1; n <= count; n++) repo.commit(`${message}: passo ${n}`);
  };

  const core = platform('piattaforma-core', { commits: 12 });
  ahead(core, CACHE, 1, 'PIA-704 cache nella transazione');
  core.git('switch', 'develop');
  core.git('worktree', 'add', join(projects, 'piattaforma', 'core-PIA-704'), CACHE);
  for (const name of ['cache/transaction-cache.ts', 'cache/cache-options.ts', 'docs/cache.md']) {
    mkdirSync(dirname(join(projects, 'piattaforma', 'core-PIA-704', name)), { recursive: true });
    writeFileSync(join(projects, 'piattaforma', 'core-PIA-704', name), 'in corso\n');
  }
  core.git('worktree', 'add', '-b', 'hotfix/PIA-690-avvio-lento', join(base, 'altrove', 'core-hotfix'), 'develop');
  core.commit('Documenta la configurazione');
  core.commit('Aggiorna le dipendenze');

  const ui = platform('piattaforma-ui');
  ahead(ui, THEME, 3, 'PIA-712 tema scuro');
  ui.receive(THEME, 'PIA-712 corregge il contrasto');

  const clients = platform('clienti/portal');
  clients.branch(THEME, 'PIA-712 colori');
  clients.git('switch', 'develop');
  clients.commit('Colori del tema', 'src/tema.ts', 'export const tema = "chiaro";\n');
  clients.push('develop');
  clients.git('switch', THEME);
  clients.commit('PIA-712 tema predefinito', 'src/tema.ts', 'export const tema = "scuro";\n');
  clients.push(THEME);
  try { clients.git('merge', 'develop'); } catch { /* il conflitto è voluto: resta un merge in sospeso */ }

  const jdbc = platform('piattaforma-jdbc');
  ahead(jdbc, CACHE, 1, 'PIA-704 chiude le connessioni');
  for (let n = 1; n <= 4; n++) jdbc.write(`src/modificato-${n}.ts`, 'in corso\n');

  ahead(platform('piattaforma-utils'), CACHE, 2, 'PIA-704 chiavi tipizzate');
  platform('piattaforma-iam').receive('develop', 'Ruoli', 'Permessi', 'Gruppi', 'Sessioni', 'Revoca');
  ahead(platform('piattaforma-dao'), 'hotfix/PIA-690-avvio-lento', 1, 'PIA-690 indici');
  platform('piattaforma-docs');

  const languages = platform('fw-lingue');
  ahead(languages, 'feature/PIA-650-traduzioni', 4, 'PIA-650 traduzioni');
  languages.write('src/bozza.ts', 'bozza\n');
  languages.git('add', '-A');
  languages.git('stash', 'push', '-m', 'traduzioni da rivedere');

  platform('fw-configurazione');
  platform('fw-notifiche').receive('develop', 'Coda delle notifiche', 'Notifiche raggruppate');
  ahead(platform('fw-documenti'), 'feature/PIA-731-anteprime', 1, 'PIA-731 anteprime');

  const portal = platform('portal', { main: 'master' });
  portal.write('src/bozza.ts', 'bozza\n');
  portal.git('add', '-A');
  portal.git('stash', 'push', '-m', 'bozza della pagina');

  platform('modulo-magazzino');
  platform('modulo-vendite').write('src/ordini.ts', 'in corso\n');
  platform('modulo-acquisti').receive('develop', 'Ordini ai fornitori');

  // Casi scomodi: nomi lunghissimi, molti contatori insieme, nessun remoto, HEAD staccato, un nome di branch ostile.
  const longBranch = 'feature/PIA-655-un-nome-di-branch-davvero-molto-lungo-per-vedere-come-si-comporta-l-interfaccia';
  const long = platform('modulo-traduzioni-e-impostazioni-internazionali-condivise');
  long.write('src/bozza.ts', 'bozza\n');
  long.git('add', '-A');
  long.git('stash', 'push', '-m', 'bozza');
  ahead(long, longBranch, 2, 'PIA-655 impostazioni');
  long.receive(longBranch, 'PIA-655 revisione');
  long.write('src/altro.ts', 'in corso\n');
  platform('script-locali', { remote: false }).git('switch', '--detach', 'HEAD~1');
  platform('strumenti').branch('feature/<img/src=x/onerror=alert(1)>', 'Nome di branch ostile');
  for (const name of ['modulo-produzione', 'modulo-logistica']) platform(name);

  for (const [name, count] of [['gestionale', 3], ['servizi-esterni', 2]]) {
    for (let n = 1; n <= count; n++) {
      const repo = repository(`${name}/${name}-${n}`, { commits: 2 });
      if (name === 'gestionale' && n === 1) repo.commit('Da inviare');
    }
  }
}

/** Le storie del grafo: quella della bozza sempre, i casi scomodi solo se chiesti. */
function createHistories() {
  const places = { projects, remotes: join(base, 'remoti'), git };
  mkdirSync(places.remotes, { recursive: true });
  richRepository(places, 'piattaforma/piattaforma-cache');
  if (!graph) return;
  wideRepository(places, 'prove/molte-corsie');
  filesRepository(places, 'prove/file-di-ogni-tipo');
  emptyRepository(places, 'prove/appena-nato');
  shallowRepository(places, 'prove/clone-parziale', 'piattaforma/piattaforma-cache');
  if (commits) longRepository(places, 'prove/storia-lunga', commits);
}

console.log('Preparo i repository di prova…');
create();
createHistories();
mkdirSync(process.env.GITWORKSPACES_HOME, { recursive: true });
if (!firstRun) {
  const workspace = (id, name, more) => ({ id, name, roots: [join(projects, id)], ...more });
  const paths = (...names) => names.map((name) => join(projects, 'piattaforma', name));
  const platform = workspace('piattaforma', 'Piattaforma', {
    favorites: paths('piattaforma-core', 'piattaforma-ui'),
    order: paths(
      'piattaforma-core', 'piattaforma-cache', 'piattaforma-ui', join('clienti', 'portal'), 'piattaforma-jdbc', 'piattaforma-utils', 'piattaforma-iam', 'piattaforma-dao', 'piattaforma-docs',
      'fw-lingue', 'fw-configurazione', 'fw-notifiche', 'fw-documenti', 'portal',
    ),
  });
  writeFileSync(join(process.env.GITWORKSPACES_HOME, 'workspaces.json'), JSON.stringify({
    version: 1, workspaces: [platform, workspace('gestionale', 'Gestionale'), workspace('servizi-esterni', 'Servizi esterni'), ...(graph ? [workspace('prove', 'Prove')] : [])],
  }));
}

const { startServer } = await import(pathToFileURL(join(dist, 'server.js')).href);
const server = await startServer({ port, webDir: join(dist, 'web'), instance: { secret: randomBytes(32).toString('hex'), build: 'demo', opened() {}, stop() {} } });
const address = () => console.log(`http://127.0.0.1:${server.port}/#c=${server.newCode()}`);
if (firstRun) console.log(`Cartella da indicare: ${projects}`);
console.log(`Repository in ${projects}\nCtrl+C per chiudere e cancellare tutto, Invio per un indirizzo nuovo.`);
address();

process.stdin.on('data', address);
const stop = async () => { await server.close(); process.exit(0); };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
