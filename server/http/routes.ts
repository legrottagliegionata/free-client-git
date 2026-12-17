import { readFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ChangeKind, ErrorCode, GroupLine, GroupResult, GroupTarget, JobInfo, JobLine, LogPage, Operation, Outcome, RepoId, RepoInfo, ServerEvent, Workspace } from '../../shared/api';
import { touchesBranches, touchesFiles } from '../../shared/change';
import { integrationRef, readBranches } from '../git/branches';
import { workMark } from '../git/marks';
import { gitIdentity, readCommit, readDiff, readLog, readLogState, readRefs, readTrunk } from '../git/read';
import { readOutgoing } from '../git/sync';
import { perform, type Priority } from '../git/queue';
import { GitError, stopNow } from '../git/run';
import { removeLeftovers } from '../git/scratch';
import { insideRepo, parseOperation, type Context } from '../git/write';
import { watchRepos, type Watching } from '../watch';
import { createAutoFetch, MAX_MINUTES, MIN_MINUTES, validInterval } from '../workspace/autofetch';
import { committedDrafts, mergeDrafts } from '../workspace/drafts';
import { ConfigError, configDir, loadWorkspaces, parseWorkspace, requested, saveWorkspaces, writeFileAtomic } from '../workspace/config';
import { discover, propose, repositoryAt } from '../workspace/discover';
import { outputTail, parseGroup, preview, runGroup, type RunOperation } from '../workspace/group';
import { missedChanges, readStatuses, StatusMemory, unreadable } from '../workspace/status';
import { buildTickets, ScanMemory } from '../workspace/tickets';
import type { FolderChooser } from '../desktop';
import { verifyRequest } from '../instance';
import type { Presence } from '../lifetime';
import { createToken, type Auth } from './auth';

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: ErrorCode) {
    super(message);
  }
}

export interface Stream {
  readonly closed: boolean;
  onClose(listener: () => void): void;
  write(value: unknown): void;
  end(): void;
}

export interface Call {
  query: URLSearchParams;
  body: unknown;
  /** Inizia una risposta a righe NDJSON: dopo questa chiamata il valore restituito dal gestore non si usa. */
  stream(): Stream;
  /** Dopo che la risposta è partita, o che chi l'ha chiesta se n'è andato. */
  afterReply(listener: () => void): void;
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  /** Senza token: lo scambio del codice di sessione e le richieste di un altro avvio, che dimostrano di conoscere il segreto. */
  open?: boolean;
  /** Limite del corpo in byte (predefinito: 1 MB). */
  maxBody?: number;
  handler(call: Call): Promise<unknown>;
}

export interface InstanceOptions {
  /** Con questo un altro avvio si fa riconoscere. */
  secret: string;
  build: string;
  /** Un altro avvio sta per aprire una finestra. */
  opened(): void;
  /** Un'altra versione prende il posto di questa: da qui in poi nessuna operazione può partire. */
  stop(): void;
}

export interface Deps {
  auth: Auth;
  emit(event: ServerEvent): void;
  addEventClient(stream: Stream): void;
  closeEventClients(): void;
  presence: Presence;
  /** Assente: nessun altro avvio può farsi riconoscere. */
  instance?: InstanceOptions;
  /** Assente dove il sistema non ha una finestra per scegliere le cartelle. */
  chooser?: FolderChooser;
}

const UI_BODY = 256 * 1024;
/** Mettere in stage tutto può voler dire decine di migliaia di percorsi. */
const RUN_BODY = 16 * 1024 * 1024;
const LOG_LIMIT = 300;
/** Oltre le pagine, per rileggere in una volta ciò che è già nel grafo. */
const MAX_LOG_LIMIT = 50_000;
// Esiti delle operazioni finite: abbastanza per ritrovarli dopo aver ricaricato la finestra, non un archivio.
const KEEP_DONE_MS = 10 * 60_000;
const MAX_DONE = 20;
// Più del tempo in cui si raccolgono gli avvisi e se ne legge lo stato.
const RECHECK_MS = 1_000;
const REPO_IDS = /^(?:[0-9a-f]{16}(?:,[0-9a-f]{16})*)?$/;
// Operazioni che toccano solo l'indice del loro repository.
const INDEX_ONLY = new Set<Operation['op']>(['stage', 'unstage', 'hunk']);
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Identificativi separati da virgole; null se il parametro non c'è. */
function idsIn(query: URLSearchParams, name: string): RepoId[] | null {
  const value = query.get(name);
  if (value !== null && !REPO_IDS.test(value)) throw new HttpError(400, 'Elenco di repository non valido', 'invalid');
  return value === null ? null : value.split(',').filter(Boolean);
}

/** Lo stato dell'interfaccia senza quello che riguarda questi workspace. */
function withoutWorkspaces(ui: Record<string, unknown>, ids: readonly string[]): Record<string, unknown> {
  const drop = (value: unknown) => (isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([id]) => !ids.includes(id))) : value);
  return { ...ui, active: ids.includes(ui.active as string) ? null : ui.active, workspaces: drop(ui.workspaces), colors: drop(ui.colors) };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function required(query: URLSearchParams, name: string): string {
  const value = query.get(name);
  if (!value) throw new HttpError(400, `Parametro mancante: ${name}`, 'invalid');
  return value;
}

export function createRoutes(deps: Deps): { routes: Route[]; jobs(): number; close(): Promise<void> } {
  // Ogni elenco vale solo per la configurazione da cui è nato: un lavoro partito prima di un salvataggio può rimettere qui quello vecchio.
  const discovered = new Map<string, { config: string; list: RepoInfo[] }>();
  let watcher: Watching | null = null;
  let watched = '';
  let watching: Promise<void> = Promise.resolve();
  /** I branch già letti, per workspace. */
  const scans = new Map<string, ScanMemory>();
  /** Lo stato dei file già letto, di qualunque workspace. */
  const statuses = new StatusMemory();
  let recheck: NodeJS.Timeout | undefined;

  /** family: chi ha in comune i riferimenti. Un worktree nuovo può comparire anche in un workspace che mostra solo altri di loro. */
  function changed(repo: RepoId, what: ChangeKind, family: readonly RepoId[] = [repo]): void {
    if (touchesBranches(what)) for (const memory of scans.values()) memory.touch([repo]);
    if (touchesFiles(what)) statuses.touch([repo]);
    const shown = what === 'worktrees' ? [...discovered.values()].flatMap(({ list }) => family.find((id) => list.some((r) => r.id === id)) ?? []) : [];
    for (const id of new Set([repo, ...shown])) deps.emit({ type: 'changed', repo: id, what });
  }

  /** I cambiamenti si vedono davvero: solo allora ci si può fidare di ciò che si era letto. */
  const trusted = () => watcher !== null && !watcher.failed();

  // L'osservatore segue i repository di ogni workspace già scoperto e si aggiorna quando la scoperta cambia.
  function refreshWatch(): Promise<void> {
    watching = watching.then(async () => {
      const all = new Map<RepoId, RepoInfo>();
      for (const { list } of discovered.values()) for (const repo of list) all.set(repo.id, repo);
      const key = (await Promise.all([...all.values()].map(async (r) => `${r.id}=${r.path} ${await gitIdentity(r.path).catch(() => '')}`))).sort().join('\n');
      if (key === watched && !watcher?.failed()) return;
      watched = key;
      // Prima si apre il nuovo, poi si chiude il vecchio: ciò che cambia in mezzo lo vede almeno uno dei due.
      const old = watcher;
      const next = watchRepos([...all.values()], changed);
      watcher = next;
      try { await next.ready; } finally { old?.flush(); old?.close(); }
      // Aprendo e chiudendo osservatori il sistema può perdere gli avvisi di tutti, non solo dei nuovi: non ci si fida più di nessuno.
      for (const memory of [statuses, ...scans.values()]) memory.touch([...all.keys()]);
      clearTimeout(recheck);
      // Chi si è mosso proprio allora si segnala lo stesso; un momento dopo, perché può ancora arrivare il suo avviso.
      recheck = setTimeout(async () => { for (const [id, what] of await missedChanges(statuses)) if (!closing) changed(id, what); }, RECHECK_MS);
      statuses.retain(new Set(all.keys()));
    }).catch(() => {});
    return watching;
  }

  async function workspaceOf(id: string): Promise<Workspace> {
    const found = (await loadWorkspaces()).find((w) => w.id === id);
    if (!found) throw new HttpError(404, 'Workspace sconosciuto');
    return found;
  }

  async function rediscover(ws: Workspace): Promise<RepoInfo[]> {
    const list = await discover(ws);
    discovered.set(ws.id, { config: JSON.stringify(ws), list });
    await refreshWatch();
    return list;
  }

  async function reposOf(ws: Workspace): Promise<RepoInfo[]> {
    const known = discovered.get(ws.id);
    return known?.config === JSON.stringify(ws) ? known.list : rediscover(ws);
  }

  // Gli id si risolvono dall'ultima scoperta: il browser non indica mai un percorso.
  async function repoOf(ws: Workspace, id: string): Promise<RepoInfo> {
    const known = (await reposOf(ws)).find((r) => r.id === id);
    if (known) return known;
    const fresh = (await rediscover(ws)).find((r) => r.id === id);
    if (!fresh) throw new HttpError(404, 'Repository sconosciuto');
    return fresh;
  }

  const context = async (query: URLSearchParams) => {
    const ws = await workspaceOf(required(query, 'ws'));
    const repo = await repoOf(ws, required(query, 'repo'));
    // Senza la cartella git non parte neanche: non è un errore del server.
    try { await stat(repo.path); } catch { throw new HttpError(404, 'La cartella del repository non esiste più'); }
    return { ws, repo };
  };

  // I riferimenti sono di tutti quelli che condividono la cartella comune di git, il repository principale e i suoi worktree; l'indice no.
  async function announce(ws: Workspace, repo: RepoInfo, what: ChangeKind): Promise<void> {
    changed(repo.id, what);
    if (!touchesBranches(what)) return;
    const root = repo.main ?? repo.id;
    for (const r of await reposOf(ws)) if (r.id !== repo.id && (r.id === root || r.main === root)) changed(r.id, 'shared');
  }

  const jobs = new Map<string, { info: JobInfo; ws: string; controller: AbortController; output?: () => string }>();
  /** Operazioni finite da poco, dalla più vecchia. */
  let done: { info: JobInfo; ws: string }[] = [];
  const settling = new Set<Promise<unknown>>();
  let closing = false;
  let choosing = false;

  async function runOperation(ctx: Context, operation: Operation, how?: { check?: () => Promise<void>; priority: Priority }): Promise<Outcome> {
    const { started, ...outcome } = await perform(ctx, operation, how);
    // Subito, senza aspettare l'osservatore: chi ascolta rilegge lo stato.
    if (started) await announce(ctx.ws, ctx.repo, INDEX_ONLY.has(operation.op) ? 'index' : 'refs').catch(() => {});
    return outcome;
  }

  /** Di ogni tipo si ricordano le ultime: i commit di una giornata non devono far dimenticare un'azione di gruppo. */
  function remember(job: (typeof done)[number]): void {
    const group = (j: typeof job) => j.info.targets !== undefined;
    const alike = [...done.filter((j) => group(j) === group(job)), job].slice(-MAX_DONE);
    done = [...done.filter((j) => group(j) !== group(job)), ...alike];
  }

  /** Avvia un lavoro che continua anche se il browser se ne va: la prima riga porta l'id con cui annullarlo. */
  async function startJob(stream: () => Stream, { ws, ...about }: { ws: string } & Pick<JobInfo, 'kind' | 'repos' | 'targets' | 'results'>, work: (out: Stream, signal: AbortSignal) => Promise<Outcome | void>, output?: () => string): Promise<void> {
    // Nessun await tra questo controllo e la registrazione: una richiesta in volo durante close() non deve partire.
    if (closing) throw new HttpError(503, 'Il server si sta chiudendo');
    const id = randomUUID();
    const controller = new AbortController();
    const info: JobInfo = { id, started: Date.now(), ...about };
    jobs.set(id, { info, ws, controller, output });
    const out = stream();
    out.write({ type: 'start', job: id } satisfies JobLine);
    const finished = (async () => {
      let last: Outcome | void = undefined;
      try { last = await work(out, controller.signal); } finally {
        jobs.delete(id);
        if (!INDEX_ONLY.has(info.kind as Operation['op'])) remember({ info: { ...info, ended: Date.now(), ...(last ? { outcome: last } : {}), ...(output ? { output: output() } : {}) }, ws });
        if (last) out.write({ type: 'end', ...last } satisfies JobLine);
        out.end();
      }
    })();
    settling.add(finished);
    try { await finished; } finally { settling.delete(finished); }
  }

  /** Come repoOf, ma per un elenco: un solo repository sconosciuto rifiuta tutta la richiesta. */
  async function groupRepos(ws: Workspace, targets: GroupTarget[]): Promise<RepoInfo[]> {
    const covers = (list: RepoInfo[]) => targets.every((t) => list.some((r) => r.id === t.repo));
    const known = await reposOf(ws);
    if (covers(known)) return known;
    const fresh = await rediscover(ws);
    if (!covers(fresh)) throw new HttpError(400, 'Un repository indicato non fa parte del workspace', 'invalid');
    return fresh;
  }

  async function groupRequest(body: unknown, running: boolean) {
    if (!isRecord(body) || typeof body.ws !== 'string') throw new HttpError(400, 'Indica workspace, azione e repository', 'invalid');
    const { action, targets } = parseGroup(body, running);
    const ws = await workspaceOf(body.ws);
    return { ws, action, targets, repos: await groupRepos(ws, targets) };
  }

  const autoFetch = createAutoFetch({ repos: reposOf, fetched: (ws, repo) => announce(ws, repo, 'shared').catch(() => {}) });
  void autoFetch.refresh();
  void removeLeftovers();

  const uiFile = () => join(configDir(), 'ui.json');
  async function readUi(): Promise<Record<string, unknown>> {
    try {
      const state: unknown = JSON.parse(await readFile(uiFile(), 'utf8'));
      return isRecord(state) ? state : {};
    } catch { return {}; }
  }
  let uiWriting: Promise<unknown> = Promise.resolve();
  /** Una modifica alla volta dello stato dell'interfaccia: ognuna parte da ciò che ha lasciato quella prima. */
  function updateUi(change: (saved: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>> {
    const done = requested(uiWriting.then(async () => {
      const next = change(await readUi());
      await writeFileAtomic(uiFile(), JSON.stringify(next));
      return next;
    }));
    uiWriting = done.catch(() => {});
    return done;
  }

  const routes: Route[] = [
    {
      method: 'POST', path: '/api/session', open: true,
      async handler({ body }) {
        const session = deps.auth.redeem(isRecord(body) ? body.code : undefined);
        if (session === null) throw new HttpError(401, 'Codice non valido o scaduto');
        return session;
      },
    },
    {
      method: 'POST', path: '/api/instance', open: true,
      async handler({ body, afterReply }) {
        const { instance } = deps;
        const sign = instance && isRecord(body) ? verifyRequest(instance.secret, body) : null;
        if (!instance || !sign || !isRecord(body)) throw new HttpError(401, 'Richiesta non riconosciuta');
        if (closing) throw new HttpError(503, 'Il server si sta chiudendo');
        switch (body.action) {
          case 'open':
            instance.opened();
            return sign({ code: deps.auth.newCode(typeof body.folder === 'string' ? body.folder : undefined), build: instance.build });
          case 'token':
            deps.auth.replace(await createToken());
            deps.closeEventClients();
            return sign({});
          case 'stop':
            if (jobs.size > 0) return sign({ stopped: false });
            closing = true;
            afterReply(instance.stop);
            return sign({ stopped: true });
          default: throw new HttpError(400, 'Richiesta sconosciuta', 'invalid');
        }
      },
    },
    {
      method: 'POST', path: '/api/presence',
      async handler({ body }) {
        if (!isRecord(body) || typeof body.window !== 'string' || !/^[\w-]{1,64}$/.test(body.window) || typeof body.open !== 'boolean') throw new HttpError(400, 'Finestra non valida', 'invalid');
        if (body.open) deps.presence.here(body.window); else deps.presence.gone(body.window);
        return {};
      },
    },
    { method: 'GET', path: '/api/folder', handler: async () => ({ available: deps.chooser !== undefined }) },
    {
      method: 'POST', path: '/api/folder',
      async handler() {
        if (!deps.chooser) throw new HttpError(400, 'Su questo sistema la cartella si scrive a mano', 'invalid');
        if (choosing) throw new HttpError(409, 'La finestra per scegliere la cartella è già aperta: controlla se è dietro alle altre');
        choosing = true;
        try { return { folder: await deps.chooser.choose() }; } catch {
          throw new HttpError(500, 'La finestra per scegliere la cartella non si è aperta: scrivi il percorso a mano');
        } finally { choosing = false; }
      },
    },
    { method: 'GET', path: '/api/ping', handler: async () => ({ app: 'gitworkspaces' }) },
    { method: 'GET', path: '/api/workspaces', handler: () => loadWorkspaces() },
    {
      method: 'PUT', path: '/api/workspaces',
      async handler({ body }) {
        if (!Array.isArray(body)) throw new HttpError(400, 'Atteso un elenco di workspace', 'invalid');
        const list = body.map(parseWorkspace);
        if (list.includes(null)) throw new HttpError(400, 'Un workspace non ha la forma attesa', 'invalid');
        const valid = list as Workspace[];
        if (new Set(valid.map((w) => w.id)).size !== valid.length) throw new HttpError(400, 'Gli identificativi dei workspace devono essere diversi', 'invalid');
        for (const ws of valid) {
          try { new RegExp(ws.ticketPattern); } catch {
            throw new HttpError(400, `L'espressione dei ticket di "${ws.name}" non è valida`, 'invalid');
          }
          if (ws.autoFetchMinutes !== null && !validInterval(ws.autoFetchMinutes)) {
            throw new HttpError(400, `L'intervallo del fetch automatico di "${ws.name}" deve essere tra ${MIN_MINUTES} e ${MAX_MINUTES} minuti`, 'invalid');
          }
        }
        const before = await loadWorkspaces().catch(() => []);
        try { await saveWorkspaces(valid); } catch (error) {
          if (error instanceof ConfigError) throw error;
          throw new HttpError(500, 'Impossibile salvare la configurazione: controlla il file dei workspace');
        }
        const gone = before.map((w) => w.id).filter((id) => !valid.some((w) => w.id === id));
        if (gone.length) await updateUi((ui) => withoutWorkspaces(ui, gone)).catch(() => {});
        // Gli altri elenchi restano, da osservare finché non si rifanno: se sono di un'altra configurazione non si usano.
        for (const map of [discovered, scans]) for (const id of map.keys()) if (!valid.some((w) => w.id === id)) map.delete(id);
        void refreshWatch();
        await autoFetch.refresh();
        deps.emit({ type: 'workspaces' });
        return valid;
      },
    },
    { method: 'POST', path: '/api/repository', handler: ({ body }) => repositoryAt(isRecord(body) ? body.path : undefined) },
    {
      method: 'POST', path: '/api/workspaces/propose',
      async handler({ body }) {
        const folder = isRecord(body) ? body.folder : undefined;
        if (typeof folder !== 'string' || folder === '') throw new HttpError(400, 'Indica una cartella', 'invalid');
        try { return await propose(folder); } catch {
          throw new HttpError(400, 'La cartella non si può leggere', 'invalid');
        }
      },
    },
    {
      method: 'GET', path: '/api/repos',
      async handler({ query }) { return rediscover(await workspaceOf(required(query, 'ws'))); },
    },
    {
      method: 'GET', path: '/api/status',
      async handler({ query, stream }) {
        const ws = await workspaceOf(required(query, 'ws'));
        const [full, shared] = [idsIn(query, 'repo'), idsIn(query, 'shared') ?? []];
        const asked = full || shared.length ? [...(full ?? []), ...shared] : null;
        let list = await reposOf(ws);
        const missing = () => asked?.filter((id) => !list.some((r) => r.id === id)) ?? [];
        if (missing().length) list = await rediscover(ws);
        const gone = missing();
        if (gone.length && gone.length === asked!.length) throw new HttpError(404, 'Repository sconosciuto');
        const chosen = asked ? list.filter((r) => asked.includes(r.id)) : list;
        const partial = (r: RepoInfo) => trusted() && shared.includes(r.id) && !full?.includes(r.id);
        const out = stream();
        for (const id of gone) out.write(unreadable(id, 'Il repository non fa più parte del workspace'));
        // Se il browser se ne va, il lavoro non ancora iniziato si salta.
        await readStatuses(ws, { full: chosen.filter((r) => !partial(r)), shared: chosen.filter(partial) }, statuses, (line) => out.write(line), () => out.closed);
        out.end();
        return undefined;
      },
    },
    {
      method: 'GET', path: '/api/tickets',
      async handler({ query }) {
        const ws = await workspaceOf(required(query, 'ws'));
        const named = idsIn(query, 'changed');
        const repos = await reposOf(ws);
        const memory = scans.get(ws.id) ?? new ScanMemory();
        scans.set(ws.id, memory);
        return buildTickets(ws, repos, memory, trusted() ? named : null);
      },
    },
    {
      method: 'GET', path: '/api/branches',
      async handler({ query }) {
        const { ws, repo } = await context(query);
        return readBranches(repo.path, ws);
      },
    },
    {
      method: 'GET', path: '/api/log',
      async handler({ query }) {
        const { ws, repo } = await context(query);
        const ref = query.get('ref');
        if (ref !== null && !(await readRefs(repo.path)).some((r) => r.ref === ref)) throw new HttpError(400, 'Riferimento non valido', 'invalid');
        const rawSkip = query.get('skip') ?? '0';
        const skip = /^\d{1,9}$/.test(rawSkip) ? Number(rawSkip) : NaN;
        if (Number.isNaN(skip)) throw new HttpError(400, 'Valore di skip non valido', 'invalid');
        const limit = Number(/^[1-9]\d{0,4}$/.exec(query.get('limit') ?? `${LOG_LIMIT}`)?.[0] ?? NaN);
        if (!(limit <= MAX_LOG_LIMIT)) throw new HttpError(400, 'Valore di limit non valido', 'invalid');
        const integration = await integrationRef(repo.path, ws);
        const { refs, ...state } = await readLogState(repo.path, integration);
        if (query.get('known') === state.version) return { ...state, unchanged: true, commits: [], more: false } satisfies LogPage;
        const [page, trunk] = await Promise.all([readLog(repo.path, { ref, skip, limit }), skip === 0 ? readTrunk(repo.path, integration, ref) : null]);
        return { ...state, ...(skip === 0 ? { refs, trunk } : {}), ...page } satisfies LogPage;
      },
    },
    {
      method: 'GET', path: '/api/commit',
      async handler({ query }) {
        const { repo } = await context(query);
        const sha = query.get('sha') ?? '';
        if (!SHA.test(sha)) throw new HttpError(400, 'Commit non valido', 'invalid');
        try { return await readCommit(repo.path, sha); } catch (error) {
          if (error instanceof GitError) throw new HttpError(404, 'Commit non trovato');
          throw error;
        }
      },
    },
    {
      method: 'GET', path: '/api/diff',
      async handler({ query }) {
        const { repo } = await context(query);
        const path = required(query, 'path');
        const old = query.get('old') ?? undefined;
        if (!insideRepo(path) || (old !== undefined && !insideRepo(old))) throw new HttpError(400, 'Percorso non valido', 'invalid');
        const file = old === undefined ? { path } : { path, old };
        if (query.has('sha')) {
          const sha = query.get('sha')!;
          if (!SHA.test(sha)) throw new HttpError(400, 'Commit non valido', 'invalid');
          try { return await readDiff(repo.path, { sha }, file); } catch (error) {
            if (error instanceof GitError) throw new HttpError(404, 'Commit non trovato');
            throw error;
          }
        }
        const staged = query.get('staged');
        if (staged !== 'true' && staged !== 'false') throw new HttpError(400, 'Indica sha oppure staged=true|false', 'invalid');
        return readDiff(repo.path, { staged: staged === 'true' }, file);
      },
    },
    {
      // Senza git: serve a sapere ogni pochi secondi se il file che si sta guardando è cambiato.
      method: 'GET', path: '/api/file',
      async handler({ query }) {
        const { repo } = await context(query);
        const path = required(query, 'path');
        if (!insideRepo(path)) throw new HttpError(400, 'Percorso non valido', 'invalid');
        return { work: await workMark(repo.path, path) };
      },
    },
    {
      method: 'GET', path: '/api/replaced',
      async handler({ query }) {
        const { ws, repo } = await context(query);
        try { return await readOutgoing(repo.path, required(query, 'ref'), ws); } catch (error) {
          if (error instanceof GitError && error.code === 'invalid') throw new HttpError(400, error.message, 'invalid');
          throw error;
        }
      },
    },
    {
      method: 'POST', path: '/api/run', maxBody: RUN_BODY,
      async handler({ body, stream }) {
        if (closing) throw new HttpError(503, 'Il server si sta chiudendo');
        if (!isRecord(body) || typeof body.ws !== 'string' || typeof body.repo !== 'string') throw new HttpError(400, 'Indica workspace, repository e operazione', 'invalid');
        const operation = parseOperation(body.operation);
        const ws = await workspaceOf(body.ws);
        const repo = await repoOf(ws, body.repo);
        const tail = outputTail();
        await startJob(stream, { ws: ws.id, kind: operation.op, repos: [repo.id] }, async (out, signal) => {
          const onOutput = (text: string) => { tail.add(text); out.write({ type: 'output', text } satisfies JobLine); };
          const outcome = await runOperation({ repo, ws, signal, onOutput }, operation);
          if (outcome.ok && operation.op === 'commit') await updateUi((ui) => ({ ...ui, drafts: committedDrafts(ui.drafts, repo.id, operation.message, operation.amend) })).catch(() => {});
          return outcome;
        }, tail.read);
        return undefined;
      },
    },
    {
      // Serve a ritrovare, dopo aver ricaricato la finestra, i lavori in corso e in coda, e gli esiti di quelli finiti da poco.
      method: 'GET', path: '/api/jobs',
      async handler({ query }) {
        const ws = await workspaceOf(required(query, 'ws'));
        done = done.filter((job) => Date.now() - job.info.ended! <= KEEP_DONE_MS);
        const running = [...jobs.values()].map(({ info, output, ...job }) => ({ ...job, info: output ? { ...info, output: output() } : info }));
        return [...running, ...done].filter((job) => job.ws === ws.id).map((job) => job.info);
      },
    },
    {
      method: 'POST', path: '/api/cancel',
      async handler({ body }) {
        const job = isRecord(body) && typeof body.job === 'string' ? jobs.get(body.job) : undefined;
        if (job) {
          job.info.stopping ??= Date.now();
          job.controller.abort();
          // Su richiesta esplicita, dopo che si è visto che un hook ci mette troppo.
          if ((body as { force?: unknown }).force === true) stopNow(job.controller.signal);
        }
        return { cancelled: job !== undefined };
      },
    },
    {
      method: 'POST', path: '/api/group/preview',
      async handler({ body }) {
        const { ws, action, targets, repos } = await groupRequest(body, false);
        return preview(ws, action, targets, repos);
      },
    },
    {
      method: 'POST', path: '/api/group/run',
      async handler({ body, stream }) {
        const { ws, action, targets, repos } = await groupRequest(body, true);
        const about = { ws: ws.id, kind: `group-${action}` as const, repos: [...new Set(targets.map((t) => t.repo))], targets, results: [] as GroupResult[] };
        await startJob(stream, about, async (out, signal) => {
          const run: RunOperation = async (repo, operation, check) => {
            const tail = outputTail();
            let keep = false;
            const outcome = await runOperation({ repo, ws, signal, onOutput: tail.add, keepOutput: () => { keep = true; } }, operation, { check, priority: 'group' });
            const output = outcome.ok && !keep ? '' : tail.read();
            return output ? { ...outcome, output } : outcome;
          };
          await runGroup(ws, action, targets, (result) => { about.results.push(result); out.write(result satisfies GroupLine); }, { repos, run });
        });
        return undefined;
      },
    },
    {
      method: 'GET', path: '/api/ui', handler: readUi,
    },
    {
      // Ogni finestra manda solo ciò che ha cambiato: si unisce al contenuto salvato, un workspace alla volta e una richiesta dopo l'altra.
      method: 'PUT', path: '/api/ui', maxBody: UI_BODY,
      async handler({ body }) {
        if (!isRecord(body) || (body.workspaces !== undefined && !isRecord(body.workspaces)) || (body.drafts !== undefined && !isRecord(body.drafts))) throw new HttpError(400, 'Atteso un oggetto JSON', 'invalid');
        const { workspaces, drafts, ...general } = body;
        return updateUi((saved) => {
          const merged = workspaces === undefined ? {} : { workspaces: { ...(isRecord(saved.workspaces) ? saved.workspaces : {}), ...workspaces } };
          return { ...saved, ...general, ...merged, ...(drafts === undefined ? {} : { drafts: mergeDrafts(saved.drafts, drafts) }) };
        });
      },
    },
    {
      method: 'GET', path: '/api/events',
      async handler({ stream }) {
        deps.addEventClient(stream());
        return undefined;
      },
    },
  ];

  return {
    routes,
    jobs: () => jobs.size,
    async close() {
      closing = true;
      for (const job of jobs.values()) job.controller.abort();
      deps.chooser?.close();
      await autoFetch.close();
      await Promise.allSettled([...settling]);
      clearTimeout(recheck);
      watcher?.close();
      watcher = null;
    },
  };
}
