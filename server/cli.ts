#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openWindow, showAlert } from './desktop';
import { createToken } from './http/auth';
import { createIcon, removeIcon } from './icon';
import { askRunning, LaunchError, withStartLock } from './instance';
import { launch, log, startDetached, trimLog, type Launched } from './launch';

const USAGE = `Uso:
  gitworkspaces [folder]             apre GitWorkspaces; con una cartella propone di crearne i workspace
  gitworkspaces icon                 crea o aggiorna l'icona in ~/Applications (macOS)
  gitworkspaces icon --remove        elimina l'icona
  gitworkspaces token --regenerate   cambia il token: le finestre aperte vanno riaperte

Opzioni:
  --port N       porta da usare (di solito 4810 o la prima libera dopo)
  --no-open      scrive l'indirizzo invece di aprire la finestra
  --version      scrive la versione
  -h, --help     mostra questo testo`;

/** Versione del pacchetto più un identificativo della build: la scrive scripts/build.mjs. */
declare const BUILD_ID: string;

const SELF = fileURLToPath(import.meta.url);
const WEB_DIR = fileURLToPath(new URL('./web', import.meta.url));
const MANIFEST = new URL('../package.json', import.meta.url);
const ICON_IMAGE = fileURLToPath(new URL('../assets/icon.icns', import.meta.url));
const MIN_NODE = [22, 22, 3];
const TRIM_MS = 10 * 60_000;
/** Una chiusura più lunga di così si spiega. */
const LATE_MS = 1_000;

const UNKNOWN = 'Comando non riconosciuto.';
const LATER = 'C\'è un\'operazione in corso, quindi resta attiva la versione precedente: l\'aggiornamento vale dal prossimo avvio.';

class UsageError extends LaunchError {
  constructor(message: string) { super(`${message}\n\n${USAGE}`); }
}

function parse() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' }, 'no-open': { type: 'boolean' }, remove: { type: 'boolean' }, regenerate: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
        'from-icon': { type: 'boolean' }, // usata dall'icona
        background: { type: 'boolean' },   // usata da --from-icon per il processo che resta attivo
      },
    });
    return { values, positionals };
  } catch (error) {
    const option = /'(-[^' ]*)/.exec((error as Error).message)?.[1];
    throw new UsageError(option ? `L'opzione ${option} non esiste o non è completa.` : UNKNOWN);
  }
}

function checkNode(): void {
  const version = process.versions.node.split('.').map(Number);
  const at = MIN_NODE.findIndex((n, i) => version[i] !== n);
  if (at >= 0 && version[at]! < MIN_NODE[at]!) {
    throw new LaunchError(`GitWorkspaces richiede Node ${MIN_NODE.join('.')} o successivo; questo è ${process.versions.node}.`);
  }
}

async function folderOf(text: string | undefined): Promise<string | undefined> {
  if (text === undefined) return undefined;
  const folder = resolve(text);
  if (!(await stat(folder).catch(() => null))?.isDirectory()) throw new UsageError(`"${text}" non è un comando né una cartella che esiste.`);
  return folder;
}

function portOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0;
  if (port < 1 || port > 65_535) throw new UsageError('La porta deve essere un numero da 1 a 65535.');
  return port;
}

const address = ({ port, code }: Launched) => `http://127.0.0.1:${port}/#c=${code}`;

/** Ctrl+C e gli altri modi di chiudere il programma interrompono le operazioni in corso; la seconda volta non si aspetta più. */
function closeOnSignal(close: () => Promise<void>): void {
  let asked = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (asked) process.exit(130);
      asked = true;
      const late = setTimeout(() => console.log('Interrompo le operazioni in corso: gli hook hanno qualche secondo per rimettere a posto ciò che hanno spostato. Ctrl+C di nuovo per non aspettare.'), LATE_MS);
      void close().finally(() => clearTimeout(late));
    });
  }
}

async function fromTerminal(folder: string | undefined, port: number | undefined, open: boolean): Promise<void> {
  const started = await launch({ build: BUILD_ID, folder, port, icon: false, webDir: WEB_DIR, onServer: closeOnSignal });
  const { server } = started;
  console.log(`GitWorkspaces è ${server ? '' : 'già '}attivo su http://127.0.0.1:${started.port}${server ? ' · Ctrl+C per chiudere' : ''}`);
  if (started.outdated) console.log(LATER);
  if (!open) console.log(`Apri entro un minuto: ${address(started)}`);
  else {
    try { await openWindow(address(started)); } catch (error) {
      console.log(`${(error as Error).message}\nApri entro un minuto: ${address(started)}`);
    }
  }
  if (await server?.closed) console.log('Chiuso: una versione aggiornata di GitWorkspaces ha preso il posto di questa.');
}

async function fromIcon(): Promise<void> {
  const started = await launch({ build: BUILD_ID, icon: true, webDir: WEB_DIR, onServer: closeOnSignal });
  const { server } = started;
  if (server) {
    setInterval(trimLog, TRIM_MS).unref();
    log(`avviato sulla porta ${started.port}`);
  }
  try { await openWindow(address(started)); } catch (error) {
    await server?.close();
    throw new LaunchError((error as Error).message);
  }
  if (started.outdated) {
    log(LATER);
    await showAlert('informational', 'GitWorkspaces è stato aggiornato', LATER);
  }
  if (!server) return;
  log(await server.closed ? 'spento: una versione aggiornata ha preso il suo posto' : 'spento');
}

async function renewToken(): Promise<void> {
  await withStartLock(async () => { if (!await askRunning({ action: 'token' })) await createToken(); });
  console.log('Token cambiato. Le finestre aperte non valgono più: riapri GitWorkspaces.');
}

async function icon(remove: boolean): Promise<void> {
  if (process.platform !== 'darwin') throw new LaunchError('Per ora l\'icona si può creare solo su macOS.');
  if (!remove) {
    console.log(`Icona pronta: ${await createIcon({ node: process.execPath, cli: SELF, image: ICON_IMAGE })}`);
    return;
  }
  const removed = await removeIcon();
  console.log(removed ? `Icona eliminata: ${removed}` : 'Non c\'è nessuna icona da eliminare.');
}

async function main(): Promise<void> {
  const { values, positionals: [first, ...others] } = parse();
  if (values.help) { console.log(USAGE); return; }
  if (values.version) { console.log((JSON.parse(await readFile(MANIFEST, 'utf8')) as { version: string }).version); return; }
  checkNode();
  if (values.background) return fromIcon();
  if (values['from-icon']) return startDetached(SELF, ['--background']);
  const command = first === 'icon' || first === 'token' ? first : null;
  if (others.length || (values.remove && command !== 'icon') || (values.regenerate ?? false) !== (command === 'token')) throw new UsageError(UNKNOWN);
  if (command === 'icon') return icon(values.remove ?? false);
  if (command === 'token') return renewToken();
  return fromTerminal(await folderOf(first), portOf(values.port), !values['no-open']);
}

main().then(() => process.exit(0), async (error: unknown) => {
  const known = error instanceof LaunchError;
  const text = known ? error.message : `GitWorkspaces non si è avviato: ${error instanceof Error ? error.message : String(error)}`;
  if (process.argv.includes('--background')) {
    log(text);
    await showAlert('critical', 'GitWorkspaces non si avvia', text);
  } else console.error(text);
  process.exit(1);
});
