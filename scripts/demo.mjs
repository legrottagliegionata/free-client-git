// Prova dell'interfaccia su repository finti: node scripts/demo.mjs <port> [--first-run] [--graph] [--commits <n>]
// --graph aggiunge il workspace "Prove" con i casi scomodi del grafo, dei file e del lavoro quotidiano (hook lenti o che falliscono, push forzati, merge a metà); --commits anche un repository con tanti commit (20000 in pochi secondi).
// Crea tutto in una cartella temporanea, con la propria configurazione di git e di GitWorkspaces, e la cancella all'uscita.
// Prima serve "pnpm build". Invio nel terminale stampa un indirizzo nuovo: il codice vale 60 secondi e una volta sola.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

/** Chi firma i commit di un collega. */
const as = (name) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: `${name.split(' ')[0].toLowerCase()}@example.com`, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: `${name.split(' ')[0].toLowerCase()}@example.com` });
let signer = {};
function git(cwd, ...args) {
  const date = new Date(Date.now() - hours * 3_600_000).toISOString();
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, ...signer } });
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
    /** Come receive, ma con il nome di chi li ha fatti. */
    receiveFrom(name, branch, ...messages) { signer = as(name); try { repo.receive(branch, ...messages); } finally { signer = {}; } },
    /** Una persona riscrive l'ultimo commit sul remoto con git commit --amend e questi argomenti. */
    amendFrom(name, branch, ...args) {
      signer = as(name);
      try {
        const other = mkdtempSync(join(base, 'collega-'));
        git(other, 'clone', '-q', '-b', branch, repo.remote, '.');
        git(other, 'commit', '--amend', ...args);
        git(other, 'push', '--force');
        git(dir, 'fetch');
      } finally { signer = {}; }
    },
    /** Git esegue questo prima di ogni commit fatto qui. */
    beforeCommit(script) { const hook = join(dir, '.git', 'hooks', 'pre-commit'); mkdirSync(dirname(hook), { recursive: true }); writeFileSync(hook, `#!/bin/sh\n${script}\n`); chmodSync(hook, 0o755); },
    /** Un branch di altri: sul remoto c'è, qui no. */
    remoteOnly(name, ...messages) { repo.branch(name, ...messages); repo.push(name); git(dir, 'switch', main); git(dir, 'branch', '-D', name); },
    /** Un branch già arrivato nel branch di integrazione. */
    finished(name, message) { repo.branch(name, message); repo.push(name); git(dir, 'switch', main); git(dir, 'merge', '--no-ff', '-m', `Merge branch '${name}'`, name); repo.push(main); },
    /** Inviato, poi eliminato dal remoto senza che i commit risultino integrati. */
    abandoned(name, ...messages) { repo.branch(name, ...messages); repo.push(name); git(dir, 'switch', main); git(dir, 'push', 'origin', '--delete', name); },
    /** Il remoto, che è una cartella qui accanto, esegue questo prima di accettare un push. */
    onReceive(script) { const hook = join(repo.remote, 'hooks', 'pre-receive'); writeFileSync(hook, `#!/bin/sh\n${script}\n`); chmodSync(hook, 0o755); },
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
const SLOW_START = 'hotfix/PIA-690-avvio-lento';
const PERMISSIONS = 'feature/PIA-688-permessi-utente';
const LOGS = 'feature/PIA-600-log-strutturati';
const PREVIEWS = 'feature/PIA-731-anteprime';

function create() {
  const own = [];
  const platform = (name, options) => { const repo = repository(`piattaforma/${name}`, options); own.push(repo); return repo; };
  /** Un branch già sul remoto, poi qualche commit da inviare. */
  const ahead = (repo, branch, count, message) => {
    repo.branch(branch, `${message}: prima parte`);
    repo.push(branch);
    for (let n = 1; n <= count; n++) repo.commit(`${message}: passo ${n}`);
  };

  const core = platform('piattaforma-core', { commits: 12 });
  // Il remoto non ha più il branch, ma in develop c'è un commit con lo stesso titolo: probabilmente è arrivato così.
  core.abandoned(SLOW_START, 'PIA-690 carica i moduli quando servono');
  core.commit('PIA-690 carica i moduli quando servono');
  core.push('develop');
  ahead(core, CACHE, 1, 'PIA-704 cache nella transazione');
  core.git('switch', 'develop');
  core.git('worktree', 'add', join(projects, 'piattaforma', 'core-PIA-704'), CACHE);
  for (const name of ['cache/transaction-cache.ts', 'cache/cache-options.ts', 'docs/cache.md']) {
    mkdirSync(dirname(join(projects, 'piattaforma', 'core-PIA-704', name)), { recursive: true });
    writeFileSync(join(projects, 'piattaforma', 'core-PIA-704', name), 'in corso\n');
  }
  core.git('worktree', 'add', join(base, 'altrove', 'core-hotfix'), SLOW_START);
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
  try { clients.git('merge', 'develop'); } catch { /* il conflitto è voluto: resta un merge in sospeso */ }

  const jdbc = platform('piattaforma-jdbc');
  ahead(jdbc, CACHE, 1, 'PIA-704 chiude le connessioni');
  jdbc.receive('develop', 'Pool delle connessioni', 'Tempo massimo delle query');
  for (let n = 1; n <= 4; n++) jdbc.write(`src/modificato-${n}.ts`, 'in corso\n');

  const utils = platform('piattaforma-utils');
  utils.finished(PERMISSIONS, 'PIA-688 funzioni comuni');
  ahead(utils, CACHE, 2, 'PIA-704 chiavi tipizzate');
  const iam = platform('piattaforma-iam');
  iam.finished(PERMISSIONS, 'PIA-688 permessi per ruolo');
  iam.abandoned(SLOW_START, 'PIA-690 legge i ruoli una volta sola', 'PIA-690 misura i tempi');
  iam.receive('develop', 'Ruoli', 'Permessi', 'Gruppi', 'Sessioni', 'Revoca');
  const dao = platform('piattaforma-dao');
  ahead(dao, SLOW_START, 1, 'PIA-690 indici');
  const docs = platform('piattaforma-docs');
  docs.finished(PERMISSIONS, 'PIA-688 guida ai permessi');
  docs.branch(THEME, 'PIA-712 schermate nel tema scuro');
  docs.push(THEME);
  docs.git('switch', 'develop');

  const languages = platform('fw-lingue');
  ahead(languages, 'feature/PIA-650-traduzioni', 4, 'PIA-650 traduzioni');
  languages.receive('develop', 'Lingua predefinita', 'Formato delle date', 'Plurali');
  languages.write('src/bozza.ts', 'bozza\n');
  languages.git('add', '-A');
  languages.git('stash', 'push', '-m', 'traduzioni da rivedere');

  // PIA-600 è un ticket contenitore: i suoi branch hanno nomi diversi, e molti sono di altri.
  const settings = platform('fw-configurazione');
  ahead(settings, LOGS, 1, 'PIA-600 livelli dei log');
  settings.git('switch', 'develop');
  const notices = platform('fw-notifiche');
  ahead(notices, LOGS, 2, 'PIA-600 log delle notifiche');
  notices.git('switch', 'develop');
  notices.receive('develop', 'Coda delle notifiche', 'Notifiche raggruppate');
  const documents = platform('fw-documenti');
  ahead(documents, PREVIEWS, 1, 'PIA-731 anteprime');
  for (const name of ['immagini', 'tabelle', 'allegati']) { documents.remoteOnly(`feature/PIA-600-${name}`, `PIA-600 ${name}`); documents.git('switch', PREVIEWS); }

  const portal = platform('portal', { main: 'master' });
  portal.write('src/bozza.ts', 'bozza\n');
  portal.git('add', '-A');
  portal.git('stash', 'push', '-m', 'bozza della pagina');

  portal.branch('feature/PIA-650-traduzioni', 'PIA-650 testi della pagina iniziale');
  portal.push('feature/PIA-650-traduzioni');
  portal.git('switch', 'master');

  const stock = platform('modulo-magazzino');
  stock.branch(PREVIEWS, 'PIA-731 anteprima delle etichette');
  stock.push(PREVIEWS);
  stock.receive(PREVIEWS, 'PIA-731 formato A6', 'PIA-731 codici a barre');
  stock.git('switch', 'develop');
  const sales = platform('modulo-vendite');
  sales.remoteOnly(CACHE, 'PIA-704 usa la cache negli ordini', 'PIA-704 svuota la cache alla conferma');
  sales.write('src/ordini.ts', 'in corso\n');
  const purchases = platform('modulo-acquisti');
  for (const name of ['fatture', 'solleciti']) purchases.remoteOnly(`feature/PIA-600-${name}`, `PIA-600 ${name}`);
  purchases.receive('develop', 'Ordini ai fornitori');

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
  const production = platform('modulo-produzione');
  production.branch('feature/PIA-600-java-25', 'PIA-600 prova con Java 25');
  production.git('switch', 'develop');
  const logistics = platform('modulo-logistica');
  logistics.git('branch', '--no-track', PREVIEWS);
  logistics.branch('prova-mappa', 'Prova della mappa');
  logistics.git('switch', 'develop');

  // Un remoto che rifiuta e uno lento, per vedere un errore e un'attesa.
  dao.onReceive('echo "Il branch non passa i controlli: manca l\'approvazione di PIA-690" >&2\nexit 1');
  jdbc.onReceive('sleep 6');
  jdbc.git('config', 'remote.origin.uploadpack', 'sleep 3; git-upload-pack');

  // Tutti aggiornati insieme, quattro minuti fa.
  const fetched = new Date(Date.now() - 4 * 60_000);
  for (const repo of own) if (repo.remote) { repo.git('fetch', '--prune', '--upload-pack', 'git-upload-pack'); utimesSync(join(repo.dir, '.git', 'FETCH_HEAD'), fetched, fetched); }

  for (const [name, count] of [['gestionale', 3], ['servizi-esterni', 2]]) {
    for (let n = 1; n <= count; n++) {
      const repo = repository(`${name}/${name}-${n}`, { commits: 2 });
      if (name === 'gestionale' && n === 1) repo.commit('Da inviare');
    }
  }
}

/** Le situazioni del lavoro quotidiano in cui la tab di un repository deve dire la cosa giusta. I remoti sono cartelle qui accanto. */
function createWork() {
  const edit = (repo, ...files) => { for (const file of files) repo.write(file, `export const nome = '${file}';\nexport const pronto = true;\n`); };
  const work = (name, branch, ...messages) => { const repo = repository(`prove/${name}`); repo.branch(branch, ...messages); repo.push(branch); return repo; };

  const slow = work('controlli-lenti', 'feature/PIA-740-esportazione', 'PIA-740 esporta le righe scelte');
  edit(slow, 'src/esportazione/righe.ts', 'src/esportazione/formato.ts', 'src/esportazione/colonne.ts', 'src/esportazione/intestazioni.ts', 'src/esportazione/valute.ts', 'docs/esportazione.md');
  slow.git('add', 'src/esportazione/righe.ts', 'src/esportazione/formato.ts');
  slow.beforeCommit('echo "lint-staged: 2 file"\nsleep 1\necho "  src/esportazione/righe.ts     ok"\necho "  src/esportazione/formato.ts   ok"\necho "test: esportazione"\nfor n in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do sleep 1; echo "  $n/20 superati"; done');

  const failing = work('controlli-falliti', 'feature/PIA-741-importi', 'PIA-741 importi con due decimali');
  edit(failing, 'src/importi/arrotonda.ts', 'src/importi/somma.ts', 'src/importi/valuta.ts');
  failing.git('add', 'src/importi/arrotonda.ts', 'src/importi/somma.ts');
  failing.beforeCommit('echo "lint-staged: 2 file"\necho "  src/importi/arrotonda.ts"\necho "    2:14  errore  \'pronto\' non è usata  no-unused-vars"\necho "  src/importi/somma.ts      ok"\necho\necho "1 problema (1 errore, 0 avvisi)"\nexit 1');

  // L'ultimo commit è stato corretto dopo averlo inviato: il remoto ha ancora la versione di prima.
  const amended = work('corretto-dopo-il-push', 'feature/PIA-742-filtri', 'PIA-742 filtro per data', 'PIA-742 filtro per stato');
  amended.write('src/filtri.ts', 'export const filtri = [\'data\', \'stato\'];\n');
  amended.git('add', '-A');
  amended.git('commit', '--amend', '-m', 'PIA-742 filtro per stato, anche archiviati');

  // Sullo stesso branch hanno lavorato altri, e qui quei commit non sono mai passati.
  const diverged = work('divergente', 'feature/PIA-743-stampe', 'PIA-743 modello della stampa');
  diverged.receiveFrom('Marco Riva', 'feature/PIA-743-stampe', 'PIA-743 margini della pagina', 'PIA-743 numeri di pagina');
  diverged.receiveFrom('Sara Conti', 'feature/PIA-743-stampe', 'PIA-743 corregge le etichette');
  diverged.commit('PIA-743 anteprima della stampa');

  // Un collega ha cambiato solo il messaggio del proprio commit, che qui c'è ancora come prima: il remoto ha già tutto.
  const behind = work('riscritto-da-altri', 'feature/PIA-749-avvisi', 'PIA-749 testo degli avvisi');
  behind.receiveFrom('Marco Riva', 'feature/PIA-749-avvisi', 'PIA-749 avvisi in coda');
  behind.git('merge', '--ff-only', '@{upstream}');
  behind.amendFrom('Marco Riva', 'feature/PIA-749-avvisi', '-m', 'PIA-749 avvisi in coda, anche senza rete');

  // Un collega ha sostituito il branch remoto, e il proprio ultimo commit ora c'è solo qui.
  const removed = work('tolto-da-altri', 'feature/PIA-750-ricevute', 'PIA-750 modello delle ricevute');
  const before = removed.git('rev-parse', 'HEAD').trim();
  removed.commit('PIA-750 numerazione delle ricevute');
  removed.push('feature/PIA-750-ricevute');
  removed.push('--force', `${before}:refs/heads/feature/PIA-750-ricevute`);
  removed.receiveFrom('Marco Riva', 'feature/PIA-750-ricevute', 'PIA-750 ricevute in inglese');

  const direct = repository('prove/branch-protetto');
  direct.commit('Aggiorna il registro delle modifiche');
  direct.commit('Versione 1.8.0');

  const merged = work('merge-risolto', 'feature/PIA-744-ricerca', 'PIA-744 ricerca per codice');
  merged.git('switch', 'develop');
  merged.commit('Indice della ricerca');
  merged.git('switch', 'feature/PIA-744-ricerca');
  merged.git('merge', '--no-ff', '--no-commit', 'develop');

  const rebased = work('rebase-a-meta', 'feature/PIA-745-menu', 'PIA-745 voci del menù');
  rebased.commit('PIA-745 ordine delle voci', 'src/menu.ts', 'export const menu = [\'file\', \'modifica\'];\n');
  rebased.git('switch', 'develop');
  rebased.commit('Menù predefinito', 'src/menu.ts', 'export const menu = [\'apri\'];\n');
  rebased.git('switch', 'feature/PIA-745-menu');
  try { rebased.git('rebase', 'develop'); } catch { /* il conflitto è voluto: resta un rebase a metà */ }

  // Passare a develop sovrascriverebbe le modifiche in corso.
  const dirty = work('modifiche-in-corso', 'feature/PIA-746-profilo', 'PIA-746 pagina del profilo');
  for (const file of ['src/profilo/dati.ts', 'src/profilo/foto.ts']) dirty.commit(`PIA-746 ${file}`, file, 'export const versione = 1;\n');
  dirty.git('switch', 'develop');
  for (const file of ['src/profilo/dati.ts', 'src/profilo/foto.ts']) dirty.commit(`Prepara ${file}`, file, 'export const versione = 2;\n');
  dirty.git('switch', 'feature/PIA-746-profilo');
  for (const file of ['src/profilo/dati.ts', 'src/profilo/foto.ts']) dirty.write(file, 'export const versione = 3;\n');
  dirty.write('src/profilo/note.ts', 'export const note = [];\n');
  for (const name of ['feature/PIA-731-anteprime', 'feature/PIA-712-tema-scuro']) { dirty.git('branch', name, 'develop~1'); dirty.git('push', '-q', '-u', 'origin', name); }
  dirty.git('worktree', 'add', join(projects, 'prove', 'modifiche-PIA-731'), 'feature/PIA-731-anteprime');
  dirty.receiveFrom('Marco Riva', 'feature/PIA-712-tema-scuro', 'PIA-712 colori del profilo');
  dirty.git('push', '-q', 'origin', 'develop:refs/heads/feature/PIA-747-notifiche');
  dirty.git('fetch');
  // L'ultimo fetch è di tre giorni fa: un branch nuovo partirebbe da lì.
  const old = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(join(dirty.dir, '.git', 'FETCH_HEAD'), old, old);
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
  createWork();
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
