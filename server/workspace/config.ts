import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Workspace } from '../../shared/api';

export const DEFAULT_TICKET_PATTERN = '[A-Z][A-Z0-9]+-\\d+';

export function configDir(): string {
  const override = process.env.GITWORKSPACES_HOME;
  if (override) return override;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'GitWorkspaces');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'GitWorkspaces');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'gitworkspaces');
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
async function readConfig(): Promise<Workspace[]> {
  const file = configFile();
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

export const loadWorkspaces = readConfig;

let saving: Promise<void> = Promise.resolve();
let tmpCounter = 0;

/** Scrive in un file temporaneo e lo rinomina: il file di destinazione non è mai a metà. */
export async function writeFileAtomic(file: string, text: string, mode?: number): Promise<void> {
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
async function write(json: string): Promise<void> {
  await readConfig();
  await writeFileAtomic(configFile(), json);
}

/** I salvataggi si accodano: l'ultimo vince e il file non è mai a metà. */
export function saveWorkspaces(list: Workspace[]): Promise<void> {
  const json = `${JSON.stringify({ version: SUPPORTED_VERSION, workspaces: list }, null, 2)}\n`;
  const result = saving.then(() => write(json));
  saving = result.catch(() => {});
  return result;
}
