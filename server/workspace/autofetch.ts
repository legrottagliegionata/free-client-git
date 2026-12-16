import type { RepoInfo, Workspace } from '../../shared/api';
import { enqueueIdle, parallel } from '../git/queue';
import { execute } from '../git/write';
import { loadWorkspaces } from './config';
import { repoPaths } from './discover';

const MINUTE_MS = 60_000;
export const MIN_MINUTES = 1;
export const MAX_MINUTES = 24 * 60;
// Pochi, e i workspace uno dopo l'altro: con la rete ferma non devono occupare tutti i processi git, che servono alle letture.
const PARALLEL = 2;
// Un remoto che non risponde non deve fermare il giro per sempre.
const MAX_FETCH_MS = 2 * MINUTE_MS;
// I timer di due workspace con lo stesso intervallo possono scattare con qualche millisecondo di differenza.
const TOLERANCE_MS = 5_000;

export const validInterval = (minutes: number) => minutes >= MIN_MINUTES && minutes <= MAX_MINUTES;

interface Deps {
  repos(ws: Workspace): Promise<RepoInfo[]>;
  fetched(ws: Workspace, repo: RepoInfo): Promise<void>;
}

/** Fetch periodico dei workspace che lo chiedono. Se non riesce non dice nulla: resta la data dell'ultimo riuscito. */
export function createAutoFetch(deps: Deps): { refresh(): Promise<void>; close(): Promise<void> } {
  const timers = new Map<string, { minutes: number; timer: NodeJS.Timeout }>();
  const rounds = new Set<string>(); // workspace con un giro in corso o in attesa
  const attempts = new Map<string, number>(); // ultimo tentativo, per cartella comune di git
  const stop = new AbortController();
  let applying: Promise<unknown> = Promise.resolve();
  let line: Promise<void> = Promise.resolve();

  /** Allinea i timer alla configurazione salvata. Chi non cambia intervallo tiene il proprio timer, altrimenti ogni salvataggio lo rimanderebbe. */
  function sync(): Promise<Workspace[]> {
    const done = applying.then(async () => {
      const list = await loadWorkspaces();
      if (stop.signal.aborted) return [];
      const wanted = new Map(list.flatMap((w) => (w.autoFetchMinutes !== null && validInterval(w.autoFetchMinutes) ? [[w.id, w.autoFetchMinutes] as const] : [])));
      for (const [id, { minutes, timer }] of timers) {
        if (wanted.get(id) === minutes) continue;
        clearInterval(timer);
        timers.delete(id);
      }
      for (const [id, minutes] of wanted) {
        if (timers.has(id)) continue;
        const timer = setInterval(() => tick(id), minutes * MINUTE_MS);
        timer.unref();
        timers.set(id, { minutes, timer });
      }
      return list;
    }).catch(() => []); // configurazione illeggibile: lo dicono già le altre richieste
    applying = done;
    return done;
  }

  function tick(id: string): void {
    if (rounds.has(id)) return;
    const now = Date.now();
    line = line.then(() => fetchAll(id, now)).catch(() => {}).finally(() => rounds.delete(id));
    rounds.add(id);
  }

  async function fetchAll(id: string, now: number): Promise<void> {
    const ws = (await sync()).find((w) => w.id === id);
    const minutes = timers.get(id)?.minutes;
    if (!ws || minutes === undefined) return;
    await parallel(await deps.repos(ws), PARALLEL, async (repo) => {
      try {
        const { commonDir } = await repoPaths(repo.path);
        // Anche un altro workspace, o un altro worktree, può averlo appena scaricato.
        if (stop.signal.aborted || now - (attempts.get(commonDir) ?? -Infinity) < minutes * MINUTE_MS - TOLERANCE_MS) return;
        const work = enqueueIdle(commonDir, async (yielded) => {
          const signal = AbortSignal.any([stop.signal, yielded, AbortSignal.timeout(MAX_FETCH_MS)]);
          await execute({ repo, ws, signal, onOutput: () => {}, unattended: true }, { op: 'fetch' });
        });
        if (work === null) return;
        attempts.set(commonDir, now);
        await work;
        await deps.fetched(ws, repo);
      } catch { /* rete assente, credenziali mancanti, repository sparito: si riprova al prossimo giro */ }
    });
  }

  return {
    async refresh() { await sync(); },
    async close() {
      stop.abort();
      await applying;
      for (const { timer } of timers.values()) clearInterval(timer);
      timers.clear();
      await line;
    },
  };
}
