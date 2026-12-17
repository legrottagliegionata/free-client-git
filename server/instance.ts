import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sameSecret } from './http/auth';
import { configDir, writeFileAtomic } from './workspace/config';

// Come un secondo avvio trova il server già attivo: un file di stato leggibile solo dall'utente, e una richiesta che lo verifica.

/** Errore di avvio con un messaggio pensato per l'utente. */
export class LaunchError extends Error {}

/** usual: la porta di sempre, da riprendere al prossimo avvio; non è quella attuale se l'ha scelta --port. */
export interface Instance { port: number; pid: number; secret: string; usual?: number }
/** Ciò che un altro avvio chiede al server attivo: un codice per una finestra nuova, di cambiare token, oppure di lasciargli il posto. */
export type InstanceAction = { action: 'open'; folder?: string } | { action: 'token' } | { action: 'stop' };
/** code: per la finestra; build: quale versione è in esecuzione; stopped: falso se c'è un'operazione in corso o in coda. */
export interface InstanceReply { code?: string; build?: string; stopped?: boolean }

const REPLY_MS = 3_000;
// Più di quanto chi si chiude può aspettare i suoi hook (stopTimes in git/run.ts), altrimenti per un momento i server sarebbero due.
const CLOSING_MS = 20_000;
const LOCK_WAIT_MS = 45_000;
const LOCK_OLD_MS = 60_000;

const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const stateFile = () => join(configDir(), 'server.json');
const isPort = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0 && (value as number) < 65_536;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function readState(): Promise<Partial<Record<keyof Instance, unknown>>> {
  try {
    const value: unknown = JSON.parse(await readFile(stateFile(), 'utf8'));
    return typeof value === 'object' && value !== null ? value : {};
  } catch { return {}; }
}

export const newSecret = () => randomBytes(32).toString('hex');

export async function saveInstance(instance: Instance): Promise<void> {
  await writeFileAtomic(stateFile(), JSON.stringify(instance), 0o600);
}

/** Resta solo la porta di sempre: al prossimo avvio si riusa, così una finestra rimasta aperta si ricollega. */
export async function forgetInstance({ usual, secret }: Instance): Promise<void> {
  if ((await readState()).secret === secret) await writeFileAtomic(stateFile(), JSON.stringify({ usual }), 0o600);
}

export async function usualPort(): Promise<number | null> {
  const { usual } = await readState();
  return isPort(usual) ? usual : null;
}

// Nessuno dei due manda mai il segreto, solo la prova di conoscerlo: dopo un arresto brusco la porta può essere di un altro programma.
const proof = (secret: string, ...parts: string[]) => createHmac('sha256', secret).update(JSON.stringify(parts)).digest('hex');

/** Dal lato del server: se la richiesta viene da chi conosce il segreto restituisce la funzione che firma la risposta. */
export function verifyRequest(secret: string, body: Record<string, unknown>): ((reply: InstanceReply) => { reply: string; proof: string }) | null {
  const { nonce, action, proof: given } = body;
  if (typeof nonce !== 'string' || typeof action !== 'string' || typeof given !== 'string') return null;
  if (!sameSecret(given, proof(secret, 'richiesta', nonce, action))) return null;
  return (value) => {
    const reply = JSON.stringify(value);
    return { reply, proof: proof(secret, 'risposta', nonce, reply) };
  };
}

async function send({ port, secret }: Instance, action: InstanceAction): Promise<InstanceReply | 'busy' | null> {
  const nonce = randomUUID();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/instance`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REPLY_MS),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...action, nonce, proof: proof(secret, 'richiesta', nonce, action.action) }),
    });
    if (response.status === 503) return 'busy';
    const { reply, proof: given } = await response.json() as { reply?: unknown; proof?: unknown };
    if (typeof reply !== 'string' || typeof given !== 'string' || !sameSecret(given, proof(secret, 'risposta', nonce, reply))) return null;
    return JSON.parse(reply) as InstanceReply;
  } catch (error) {
    return (error as Error).name === 'TimeoutError' ? 'busy' : null;
  }
}

/** Chiede qualcosa al server attivo; null se non ce n'è uno. Se si sta chiudendo o non risponde aspetta, ma non all'infinito: poi lo dice a silent. */
export async function askRunning(action: InstanceAction, silent?: (instance: Instance) => void): Promise<{ instance: Instance; reply: InstanceReply } | null> {
  const end = Date.now() + CLOSING_MS;
  for (;;) {
    const { port, pid, secret } = await readState();
    if (!isPort(port) || typeof pid !== 'number' || typeof secret !== 'string' || !alive(pid)) return null;
    const instance = { port, pid, secret };
    const reply = await send(instance, action);
    if (reply === null) return null;
    if (reply !== 'busy') return { instance, reply };
    if (Date.now() > end) { silent?.(instance); return null; }
    await pause(100);
  }
}

/** Chiede al server di lasciare il posto e aspetta che abbia liberato la porta. Falso se ha un'operazione in corso o in coda: resta attivo. */
export async function stopRunning(instance: Instance): Promise<boolean> {
  const reply = await send(instance, { action: 'stop' });
  if (reply !== null && reply !== 'busy' && !reply.stopped) return false;
  const end = Date.now() + CLOSING_MS;
  // Toglie il proprio segreto dal file solo dopo aver chiuso la porta.
  while (alive(instance.pid) && (await readState()).secret === instance.secret) {
    if (Date.now() > end) throw new LaunchError('La versione precedente di GitWorkspaces non si è ancora chiusa: riprova tra un minuto.');
    await pause(50);
  }
  return true;
}

const readText = (file: string) => readFile(file, 'utf8').catch(() => null);

/** Toglie il blocco di un avvio interrotto: il processo non c'è più, oppure è troppo vecchio. */
async function removeStale(file: string): Promise<void> {
  const seen = await readText(file);
  if (seen === null) return;
  const pid = Number.parseInt(seen, 10);
  const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => 0);
  if (age < LOCK_OLD_MS && (Number.isNaN(pid) || alive(pid))) return;
  const aside = `${file}.${randomUUID()}`;
  try {
    await rename(file, aside);
    // Nel frattempo un altro può averlo già sostituito con il proprio: si rimette al suo posto.
    if (await readText(aside) !== seen) await link(aside, file);
  } catch { /* lo ha già tolto un altro */ }
  await rm(aside, { force: true });
}

/** Un avvio alla volta: due doppi clic nello stesso istante devono dare un solo server. */
export async function withStartLock<T>(work: () => Promise<T>): Promise<T> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const file = join(configDir(), 'start.lock');
  const mine = `${process.pid} ${randomUUID()}`;
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { await writeFile(file, mine, { flag: 'wx', mode: 0o600 }); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await removeStale(file);
    if (Date.now() > end) throw new LaunchError('Un altro avvio di GitWorkspaces non è ancora finito: riprova tra un minuto.');
    await pause(50);
  }
  try { return await work(); } finally {
    if (await readText(file) === mine) await rm(file, { force: true });
  }
}
