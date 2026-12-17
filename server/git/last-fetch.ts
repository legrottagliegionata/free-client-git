import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir, requested, writeFileAtomic } from '../workspace/config';

// Ultimo fetch riuscito per cartella comune di git: un fetch non riuscito svuota FETCH_HEAD, e la data andrebbe persa.
interface Memory { file: string; known: Promise<Map<string, number>>; writing: Promise<void>; queued: Promise<void> | null }
/** Una per ogni cartella dei dati. */
const memories = new Map<string, Memory>();

function memory(): Memory {
  const file = join(configDir(), 'fetches.json');
  const found = memories.get(file) ?? { file, known: load(file), writing: Promise.resolve(), queued: null };
  memories.set(file, found);
  return found;
}

/** Il file è solo un ricordo: se manca o è rovinato si riparte da FETCH_HEAD. */
async function load(file: string): Promise<Map<string, number>> {
  const dates = new Map<string, number>();
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { fetches?: Record<string, unknown> } | null;
    for (const [dir, at] of Object.entries(parsed?.fetches ?? {})) {
      if (typeof at === 'number' && at > 0 && at <= Date.now()) dates.set(dir, at);
    }
  } catch { /* assente o rovinato */ }
  return dates;
}

/** Più date imparate insieme finiscono in una scrittura sola. */
function save(kept: Memory, dates: Map<string, number>): Promise<void> {
  kept.queued ??= kept.writing = requested(kept.writing.then(async () => {
    kept.queued = null;
    await writeFileAtomic(kept.file, JSON.stringify({ fetches: Object.fromEntries(dates) }));
  }).catch(() => {}));
  return kept.queued;
}

async function remember(commonDir: string, at: number): Promise<void> {
  const kept = memory();
  const dates = await kept.known;
  if (dates.get(commonDir) === at) return;
  dates.set(commonDir, at);
  await save(kept, dates);
}

/** Data dell'ultimo fetch riuscito, in uno qualunque dei worktree noti. Un FETCH_HEAD vuoto è di un fetch non riuscito. */
export async function lastFetch({ gitDir, commonDir }: { gitDir: string; commonDir: string }): Promise<number | null> {
  const found = await Promise.all([gitDir, commonDir].map((dir) => stat(join(dir, 'FETCH_HEAD')).then((s) => (s.size > 0 ? s.mtimeMs : 0), () => 0)));
  const last = Math.max((await memory().known).get(commonDir) ?? 0, ...found);
  if (last > 0) await remember(commonDir, last);
  return last || null;
}

/** Un fetch riuscito può lasciare FETCH_HEAD vuoto, se il remoto non aveva nulla da dare. */
export function noteFetch(commonDir: string): Promise<void> {
  return remember(commonDir, Date.now());
}
