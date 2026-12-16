// Prova dell'interfaccia su repository finti: node scripts/demo.mjs <porta> [--prima-apertura]
// Crea tutto in una cartella temporanea, con la propria configurazione di git e di GitWorkspaces, e la cancella all'uscita.
// Prima serve "pnpm build". Invio nel terminale stampa un indirizzo nuovo: il codice vale 60 secondi e una volta sola.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const port = Number(process.argv[2]);
const firstRun = process.argv.includes('--prima-apertura');
const dist = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist');
if (!Number.isInteger(port) || port < 0) { console.error('Uso: node scripts/demo.mjs <porta> [--prima-apertura]'); process.exit(1); }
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

function create() {
  const core = repository('piattaforma/piattaforma-core', { commits: 12 });
  core.branch('feature/PIA-704-cache-in-transazione', 'PIA-704 cache nella transazione', 'PIA-704 test della cache');
  core.push('feature/PIA-704-cache-in-transazione');
  core.commit('PIA-704 scadenza configurabile');
  core.git('switch', 'develop');
  core.git('worktree', 'add', join(projects, 'piattaforma', 'core-PIA-704'), 'feature/PIA-704-cache-in-transazione');
  core.git('worktree', 'add', '-b', 'hotfix/PIA-690-avvio-lento', join(base, 'altrove', 'core-hotfix'), 'develop');
  writeFileSync(join(base, 'altrove', 'core-hotfix', 'README.md'), 'modifica nel worktree\n');
  core.commit('Documenta la configurazione');
  core.commit('Aggiorna le dipendenze');

  const jdbc = repository('piattaforma/piattaforma-jdbc');
  jdbc.branch('feature/PIA-704-cache-in-transazione', 'PIA-704 chiude le connessioni');
  for (let n = 1; n <= 4; n++) jdbc.write(`src/modificato-${n}.ts`, 'in corso\n');

  const ui = repository('piattaforma/piattaforma-ui');
  ui.receive('develop', 'Corregge il contrasto', 'Nuova icona');

  const languages = repository('piattaforma/modulo-traduzioni-e-impostazioni-internazionali-condivise');
  languages.branch('feature/PIA-650-un-nome-di-branch-davvero-molto-lungo-per-vedere-come-si-comporta-l-interfaccia', 'PIA-650 traduzioni');
  languages.push('HEAD');
  languages.commit('PIA-650 altre traduzioni');
  languages.receive('feature/PIA-650-un-nome-di-branch-davvero-molto-lungo-per-vedere-come-si-comporta-l-interfaccia', 'PIA-650 revisione');

  const portal = repository('piattaforma/portal', { main: 'master' });
  portal.write('src/bozza.ts', 'bozza\n');
  portal.git('add', '-A');
  portal.git('stash', 'push', '-m', 'bozza della pagina');

  const other = repository('piattaforma/clienti/portal');
  other.branch('feature/PIA-712-tema', 'PIA-712 tema scuro');
  other.git('switch', 'develop');
  other.commit('Colori del tema', 'src/tema.ts', 'export const tema = "chiaro";\n');
  other.git('switch', 'feature/PIA-712-tema');
  other.commit('PIA-712 tema predefinito', 'src/tema.ts', 'export const tema = "scuro";\n');
  try { other.git('merge', 'develop'); } catch { /* il conflitto è voluto: resta un merge in sospeso */ }

  const scripts = repository('piattaforma/script-locali', { remote: false });
  scripts.git('switch', '--detach', 'HEAD~1');

  const docs = repository('piattaforma/documentazione');
  docs.branch('feature/<img/src=x/onerror=alert(1)>', 'Nome di branch ostile');

  for (const [name, count] of [['gestionale', 3], ['servizi-esterni', 2]]) {
    for (let n = 1; n <= count; n++) {
      const repo = repository(`${name}/${name}-${n}`, { commits: 2 });
      if (n === 1) repo.commit('Da inviare');
    }
  }
}

console.log('Preparo i repository di prova…');
create();
mkdirSync(process.env.GITWORKSPACES_HOME, { recursive: true });
if (!firstRun) {
  const workspace = (id, name) => ({ id, name, roots: [join(projects, id)] });
  writeFileSync(join(process.env.GITWORKSPACES_HOME, 'workspaces.json'), JSON.stringify({
    version: 1, workspaces: [workspace('piattaforma', 'Piattaforma'), workspace('gestionale', 'Gestionale'), workspace('servizi-esterni', 'Servizi esterni')],
  }));
}

const { startServer } = await import(pathToFileURL(join(dist, 'server.js')).href);
const server = await startServer({ port, webDir: join(dist, 'web') });
const address = () => console.log(`http://127.0.0.1:${server.port}/#c=${server.newCode()}`);
if (firstRun) console.log(`Cartella da indicare: ${projects}`);
console.log(`Repository in ${projects}\nCtrl+C per chiudere e cancellare tutto, Invio per un indirizzo nuovo.`);
address();

process.stdin.on('data', address);
const stop = async () => { await server.close(); process.exit(0); };
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
