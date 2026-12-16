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

function parseWorkspace(value: unknown): Workspace | null {
  if (!isRecord(value)) return null;
  const { id, name, roots, excluded = [], extra = [], order = [], favorites = [] } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || !isStrings(roots)) return null;
  if (!isStrings(excluded) || !isStrings(extra) || !isStrings(order) || !isStrings(favorites)) return null;
  const { ticketPattern = DEFAULT_TICKET_PATTERN, integration = {}, done = {}, autoFetchMinutes = null } = value;
  if (typeof ticketPattern !== 'string' || !isRecord(integration) || !isRecord(done)) return null;
  if (autoFetchMinutes !== null && typeof autoFetchMinutes !== 'number') return null;
  return {
    id, name, roots, excluded, extra, order, favorites, ticketPattern, autoFetchMinutes,
    integration: integration as Workspace['integration'],
    done: done as Workspace['done'],
  };
}

/** Un file illeggibile non si tratta come vuoto: il salvataggio successivo lo cancellerebbe. */
export async function loadWorkspaces(): Promise<Workspace[]> {
  const file = configFile();
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Impossibile leggere la configurazione ${file}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`La configurazione ${file} non è un JSON valido (${(error as Error).message}). Correggi o sposta il file: non viene sovrascritto.`);
  }
  const list = isRecord(parsed) && Array.isArray(parsed.workspaces) ? parsed.workspaces.map(parseWorkspace) : null;
  if (!list || list.includes(null)) {
    throw new Error(`La configurazione ${file} non ha la forma attesa. Correggi o sposta il file: non viene sovrascritto.`);
  }
  return list as Workspace[];
}

let saving: Promise<void> = Promise.resolve();
let tmpCounter = 0;

/** Scrive in un file temporaneo e lo rinomina: il file di destinazione non è mai a metà. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  try {
    await writeFile(tmp, text);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

const write = (json: string) => writeFileAtomic(configFile(), json);

/** I salvataggi si accodano: l'ultimo vince e il file non è mai a metà. */
export function saveWorkspaces(list: Workspace[]): Promise<void> {
  const json = `${JSON.stringify({ version: 1, workspaces: list }, null, 2)}\n`;
  const result = saving.then(() => write(json));
  saving = result.catch(() => {});
  return result;
}
