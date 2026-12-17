import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Workspace } from '../../shared/api';

export const DEFAULT_TICKET_PATTERN = '[A-Z][A-Z0-9]+-\\d+';

function currentDir(): string {
  const override = process.env.GITWORKSPACES_HOME;
  if (override) return override;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'GitWorkspaces');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'GitWorkspaces');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gitworkspaces');
}

interface Owner { dir: string; closed: boolean; writing: Set<Promise<unknown>> }
const owner = new AsyncLocalStorage<Owner>();

/** Per il lavoro di un server è la cartella con cui è partito, anche molto dopo e anche se intanto l'ambiente è cambiato. */
export const configDir = (): string => owner.getStore()?.dir ?? currentDir();

export interface DataFolder {
  /** Ciò che parte da qui, compreso quello che succede dopo, usa questa cartella. */
  run<T>(work: () => T): T;
  /** Aspetta le scritture già chieste. Da lì in poi nessuna parte più: una lettura rimasta a metà non scrive dopo la chiusura. */
  close(): Promise<void>;
}

export function openDataFolder(): DataFolder {
  const mine: Owner = { dir: configDir(), closed: false, writing: new Set() };
  return {
    run: (work) => owner.run(mine, work),
    async close() {
      while (mine.writing.size) await Promise.allSettled([...mine.writing]);
      mine.closed = true;
    },
  };
}

/** Di chi avvia il server, non del server: continua a valere anche dopo la sua chiusura. */
export const outside = <A extends unknown[], T>(work: (...args: A) => T): ((...args: A) => T) => AsyncLocalStorage.bind(work);

/** Da chiamare prima di scrivere nella cartella dei dati. */
export function checkOpen(): void {
  if (owner.getStore()?.closed) throw new Error('Il server è chiuso: non si scrive più nella cartella dei dati');
}

/** Una scrittura chiesta, anche se aspetta il suo turno: chi chiude la aspetta. */
export function requested<T>(write: Promise<T>): Promise<T> {
  const writing = owner.getStore()?.writing;
  writing?.add(write);
  const done = () => { writing?.delete(write); };
  write.then(done, done);
  return write;
}

const configFile = () => join(configDir(), 'workspaces.json');

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === 'string');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseWorkspace(value: unknown): Workspace | null {
  if (!isRecord(value)) return null;
  const { id, name, roots, excluded = [], extra = [], order = [], favorites = [] } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || !isStrings(roots)) return null;
  if (!isStrings(excluded) || !isStrings(extra) || !isStrings(order) || !isStrings(favorites)) return null;
  const { ticketPattern = DEFAULT_TICKET_PATTERN, integration = {}, done = {}, autoFetchMinutes = null } = value;
  if (typeof ticketPattern !== 'string' || !isRecord(integration) || !isRecord(done)) return null;
  if (!Object.values(integration).every((v) => typeof v === 'string')) return null;
  if (!Object.values(done).every((marks) => isRecord(marks) && Object.values(marks).every((v) => typeof v === 'string'))) return null;
  if (autoFetchMinutes !== null && typeof autoFetchMinutes !== 'number') return null;
  return {
    id, name, roots, excluded, extra, order, favorites, ticketPattern, autoFetchMinutes,
    integration: integration as Workspace['integration'],
    done: done as Workspace['done'],
  };
}

const SUPPORTED_VERSION = 1;

/** Configurazione non utilizzabile: il messaggio è pensato per l'utente (cosa non va, quale file, che non è stato toccato). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Un file illeggibile non si tratta come vuoto: il salvataggio successivo lo cancellerebbe. */
async function readConfig(file = configFile()): Promise<Workspace[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ConfigError(`Impossibile leggere la configurazione ${file} (${(error as NodeJS.ErrnoException).code ?? 'errore sconosciuto'}). Il file non è stato modificato.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(`La configurazione ${file} non è un JSON valido. Correggi o sposta il file: non è stato modificato.`);
  }
  if (isRecord(parsed) && typeof parsed.version === 'number' && parsed.version > SUPPORTED_VERSION) {
    throw new ConfigError(`La configurazione ${file} ha la versione ${parsed.version}, più recente di quella supportata (${SUPPORTED_VERSION}). Aggiorna GitWorkspaces: il file non è stato modificato.`);
  }
  const list = isRecord(parsed) && Array.isArray(parsed.workspaces) ? parsed.workspaces.map(parseWorkspace) : null;
  if (!list || list.includes(null)) {
    throw new ConfigError(`La configurazione ${file} non ha la forma attesa. Correggi o sposta il file: non è stato modificato.`);
  }
  return list as Workspace[];
}

export const loadWorkspaces = (): Promise<Workspace[]> => readConfig();

let saving: Promise<void> = Promise.resolve();
let tmpCounter = 0;

/** Scrive in un file temporaneo e lo rinomina: il file di destinazione non è mai a metà. */
export function writeFileAtomic(file: string, text: string, mode?: number): Promise<void> {
  return requested(replace(file, text, mode));
}

async function replace(file: string, text: string, mode?: number): Promise<void> {
  checkOpen();
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  try {
    await writeFile(tmp, text, { mode });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

// Un file che non si capisce può contenere il lavoro dell'utente: non lo si sostituisce.
async function write(file: string, json: string): Promise<void> {
  await readConfig(file);
  await writeFileAtomic(file, json);
}

/** I salvataggi si accodano: l'ultimo vince e il file non è mai a metà. */
export function saveWorkspaces(list: Workspace[]): Promise<void> {
  const json = `${JSON.stringify({ version: SUPPORTED_VERSION, workspaces: list }, null, 2)}\n`;
  const file = configFile();
  const result = requested(saving.then(() => write(file, json)));
  saving = result.catch(() => {});
  return result;
}
