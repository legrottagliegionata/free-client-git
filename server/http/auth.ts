import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from '../workspace/config';

const TOKEN_BYTES = 32;
const CODE_TTL_MS = 60_000;
const IS_WINDOWS = process.platform === 'win32';

const isToken = (text: string) => /^[0-9a-f]{64}$/.test(text);

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Il token resta lo stesso tra un avvio e l'altro; un file malformato si rigenera. */
export async function loadToken(): Promise<string> {
  const dir = configDir();
  const file = join(dir, 'token');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!IS_WINDOWS) await chmod(dir, 0o700);
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    if (isToken(existing)) {
      if (!IS_WINDOWS) await chmod(file, 0o600);
      return existing;
    }
  } catch { /* assente: si crea */ }
  const token = randomBytes(TOKEN_BYTES).toString('hex');
  // Il file nasce già con i permessi giusti: non esiste un istante in cui altri utenti possono leggerlo.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, `${token}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return token;
}

export interface Auth {
  /** Codice monouso valido 60 secondi, da mettere nell'indirizzo di apertura. */
  newCode(): string;
  /** Scambia un codice con il token: il codice vale una volta sola. */
  redeem(code: unknown): string | null;
  check(header: string | string[] | undefined): boolean;
}

export function createAuth(token: string): Auth {
  const codes = new Map<string, number>();
  const purge = () => {
    const now = Date.now();
    for (const [code, expires] of codes) if (expires <= now) codes.delete(code);
  };
  return {
    newCode() {
      purge();
      const code = randomBytes(16).toString('hex');
      codes.set(code, Date.now() + CODE_TTL_MS);
      return code;
    },
    redeem(code) {
      purge();
      if (typeof code !== 'string') return null;
      let found: string | null = null;
      for (const known of codes.keys()) if (sameSecret(code, known)) found = known;
      if (found === null) return null;
      codes.delete(found);
      return token;
    },
    check(header) {
      return typeof header === 'string' && sameSecret(header, token);
    },
  };
}

/**
 * Host e Origin ammessi: il controllo su Host blocca il DNS rebinding, quello su Origin le richieste di altri siti.
 * Solo 127.0.0.1: "localhost" può risolvere su ::1, dove un altro utente potrebbe avere un server proprio sulla stessa porta.
 */
export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`]);
}

export function originAllowed(hosts: Set<string>, host: string | undefined, origin: string | undefined): boolean {
  if (host === undefined || !hosts.has(host)) return false;
  if (origin === undefined) return true;
  return origin.startsWith('http://') && hosts.has(origin.slice('http://'.length));
}
