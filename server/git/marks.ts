import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_BYTES = 1024 * 1024;
/** Di più, in una lettura sola, non se ne tengono a mente: chi ha migliaia di file cambiati non li ha scelti uno a uno. */
const MAX_AT_ONCE = 200;
const MAX_KEPT = 5_000;
const PARALLEL = 8;

/** Segno del contenuto di un file della cartella, senza leggerlo: cambia a ogni scrittura, anche se la data viene rimessa com'era. "-" se non c'è. */
export async function workMark(path: string, file: string): Promise<string> {
  let info: BigIntStats;
  try { info = await lstat(join(path, file), { bigint: true }); } catch { return '-'; }
  return [info.size, info.mode, info.mtimeNs, info.ctimeNs].map((n) => n.toString(36)).join('.');
}

/** Impronte dei contenuti, per file e segno: così un file riscritto uguale si riconosce. Le più vecchie escono. */
const kept = new Map<string, string>();
const reading = new Set<string>();
const keyOf = (path: string, file: string, mark: string) => `${join(path, file)}\0${mark}`;

async function hashOf(path: string, file: string, mark: string): Promise<string | null> {
  const full = join(path, file);
  try {
    const info = await lstat(full);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    const hash = createHash('sha256').update(await readFile(full)).digest('base64');
    // Cambiato mentre lo si leggeva: non si sa di quale segno sia.
    return await workMark(path, file) === mark ? hash : null;
  } catch { return null; }
}

/** Legge, senza che nessuno debba aspettare, i contenuti a cui questi segni si riferiscono. Di quelli già noti non rilegge nulla. */
export async function remember(path: string, files: readonly { file: string; mark: string }[]): Promise<void> {
  const fresh = files.slice(0, MAX_AT_ONCE).filter(({ file, mark }) => mark !== '-' && !kept.has(keyOf(path, file, mark)) && !reading.has(keyOf(path, file, mark)));
  for (const { file, mark } of fresh) reading.add(keyOf(path, file, mark));
  for (let n = 0; n < fresh.length; n += PARALLEL) {
    await Promise.all(fresh.slice(n, n + PARALLEL).map(async ({ file, mark }) => {
      const key = keyOf(path, file, mark);
      const hash = await hashOf(path, file, mark);
      reading.delete(key);
      if (hash !== null) kept.set(key, hash);
    }));
  }
  for (const key of kept.keys()) { if (kept.size <= MAX_KEPT) break; kept.delete(key); }
}

/** Il file è ancora quello a cui si riferisce il segno, o uno riscritto uguale. */
export async function sameWork(path: string, file: string, seen: string): Promise<boolean> {
  const now = await workMark(path, file);
  if (now === seen) return true;
  const shape = (mark: string) => mark.split('.').slice(0, 2).join('.'); // dimensione e modo
  const hash = kept.get(keyOf(path, file, seen));
  return hash !== undefined && shape(now) === shape(seen) && await hashOf(path, file, now) === hash;
}
