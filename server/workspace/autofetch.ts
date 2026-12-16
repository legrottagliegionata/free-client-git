import type { RepoInfo, Workspace } from '../../shared/api';
import { lastFetch } from '../git/last-fetch';
import { enqueueIdle, parallel, withNetwork } from '../git/queue';
import { execute } from '../git/write';
import { loadWorkspaces } from './config';
import { repoPaths } from './discover';

const MINUTE_MS = 60_000;
export const MIN_MINUTES = 1;
export const MAX_MINUTES = 24 * 60;
// Metà dei posti di rete, e i workspace uno dopo l'altro: gli altri restano a ciò che chiede l'utente.
const PARALLEL = 2;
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
  /** Ultimo tentativo, per cartella comune di git: quando è scattato il giro e la data che ha lasciato. */
  const attempts = new Map<string, { tick: number; left: number | null }>();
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

  async function fetchAll(id: string, tick: number): Promise<void> {
    const ws = (await sync()).find((w) => w.id === id);
    const minutes = timers.get(id)?.minutes;
    if (!ws || minutes === undefined) return;
    const recent = (elapsed: number) => elapsed >= 0 && elapsed < minutes * MINUTE_MS - TOLERANCE_MS;
    /** Già scaricato in questo intervallo, da chiunque. Il fetch del giro precedente conta da quando il giro è scattato, non da quando è finito. */
    const fresh = (commonDir: string, last: number | null) => {
      const attempt = attempts.get(commonDir);
      if (attempt && recent(tick - attempt.tick)) return true;
      return last !== null && last !== attempt?.left && recent(Date.now() - last);
    };

    const found = await Promise.all((await deps.repos(ws)).map(async (repo) => {
      try {
        const paths = await repoPaths(repo.path);
        return { repo, paths, last: await lastFetch(paths) };
      } catch { return null; } // repository sparito
    }));
    const due = found.filter((f) => f !== null).sort((a, b) => (a.last ?? 0) - (b.last ?? 0));
    await parallel(due, PARALLEL, async ({ repo, paths }) => {
      const { commonDir } = paths;
      try {
        const last = await lastFetch(paths); // il giro può durare: nel frattempo può averlo scaricato l'utente
        if (stop.signal.aborted || fresh(commonDir, last)) return;
        const work = enqueueIdle(commonDir, (yielded) => {
          const signal = AbortSignal.any([stop.signal, yielded]);
          return withNetwork(signal, async () => { await execute({ repo, ws, signal, onOutput: () => {}, unattended: true }, { op: 'fetch' }); });
        });
        if (work === null) return;
        const attempt = { tick, left: last };
        attempts.set(commonDir, attempt);
        await work;
        attempt.left = await lastFetch(paths);
        await deps.fetched(ws, repo);
      } catch { /* rete assente o credenziali mancanti: si riprova al prossimo giro */ }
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
