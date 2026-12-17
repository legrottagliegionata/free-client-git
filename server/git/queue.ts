import type { Operation, Outcome } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { cancelled, GitError, MAX_NETWORK } from './run';
import { execute, type Context } from './write';

/** Di chi è un'operazione di rete: chi aspetta passa in quest'ordine, e a parità vale l'ordine di richiesta. */
export type Priority = 'user' | 'group' | 'auto';
const CLASSES: Priority[] = ['user', 'group', 'auto'];

interface Waiter { key: string; order: number; start(): void }

// Un'operazione alla volta per ogni repository (e i suoi worktree): la chiave è la cartella comune di git.
const running = new Set<string>();
const local = new Map<string, Waiter[]>(); // in attesa, per repository
const network: Record<Priority, Waiter[]> = { user: [], group: [], auto: [] };
let slots = 0; // operazioni di rete in corso, in tutto il server
let requests = 0;
// Operazioni in corso che non passano dalla coda.
const outside = new Map<string, number>();
// Fetch automatici in corso, da interrompere se l'utente chiede qualcosa sullo stesso repository.
const background = new Map<string, AbortController>();

/**
 * Avvia tutto ciò che può partire. Un'operazione di rete parte solo con un posto di rete e il repository liberi insieme:
 * finché aspetta non occupa nessuno dei due, e quelle locali le passano davanti.
 */
function schedule(): void {
  for (const [key, waiting] of local) {
    if (running.has(key)) continue;
    running.add(key);
    waiting.shift()!.start();
    if (waiting.length === 0) local.delete(key);
  }
  for (const name of CLASSES) {
    const waiting = network[name];
    for (let i = 0; i < waiting.length && slots < MAX_NETWORK;) {
      const { key, start } = waiting[i]!;
      if (running.has(key)) { i++; continue; }
      waiting.splice(i, 1);
      running.add(key);
      slots++;
      start();
    }
  }
}

function insert(waiting: Waiter[], waiter: Waiter): void {
  const after = waiting.findIndex((w) => w.order > waiter.order);
  waiting.splice(after === -1 ? waiting.length : after, 0, waiter);
}

interface Request { key: string; /** null: operazione locale. */ priority: Priority | null; order?: number; signal: AbortSignal }

/** Esegue work quando è il suo turno. Se nel frattempo è annullata esce subito, e non parte mai. */
export async function inTurn<T>({ key, priority, order = ++requests, signal }: Request, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw cancelled();
  await new Promise<void>((resolve, reject) => {
    const waiting = () => (priority ? network[priority] : local.get(key) ?? []);
    const onAbort = () => {
      waiting().splice(waiting().indexOf(waiter), 1);
      if (!priority && waiting().length === 0) local.delete(key);
      reject(cancelled());
      schedule(); // un'operazione di rete può aspettare solo noi
    };
    const waiter: Waiter = { key, order, start() { signal.removeEventListener('abort', onAbort); resolve(); } };
    signal.addEventListener('abort', onAbort, { once: true });
    if (!priority && !local.has(key)) local.set(key, []);
    insert(waiting(), waiter);
    schedule();
  });
  try {
    if (signal.aborted) throw cancelled();
    return await work();
  } finally {
    running.delete(key);
    if (priority) slots--;
    schedule();
  }
}

/** Quanto è occupato adesso: alla fine di tutto deve essere zero. */
export function queueState(): { running: number; waiting: number; slots: number } {
  const all = [...local.values(), ...Object.values(network)];
  return { running: running.size + outside.size, waiting: all.reduce((n, list) => n + list.length, 0), slots };
}

const busy = (key: string) =>
  running.has(key) || local.has(key) || outside.has(key) || Object.values(network).some((list) => list.some((w) => w.key === key));

/**
 * Lavoro di rete che nessuno ha chiesto: si accoda solo se il repository è libero (altrimenti null) e si interrompe appena
 * l'utente chiede un'operazione, che non deve aspettare un fetch fermo sulla rete.
 */
export function enqueueIdle(key: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<void>): Promise<void> | null {
  if (busy(key)) return null;
  return inTurn({ key, priority: 'auto', signal }, async () => {
    const controller = new AbortController();
    background.set(key, controller);
    try { await work(AbortSignal.any([signal, controller.signal])); } finally { background.delete(key); }
  });
}

async function unqueued<T>(key: string, work: () => Promise<T>): Promise<T> {
  outside.set(key, (outside.get(key) ?? 0) + 1);
  try { return await work(); } finally {
    const left = outside.get(key)! - 1;
    if (left) outside.set(key, left); else outside.delete(key);
  }
}

/** Applica work a ogni elemento, al massimo limit alla volta, nell'ordine dato. */
export async function parallel<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

export const UNREADABLE = 'Impossibile leggere il repository: controlla che la cartella esista ancora';

export type { Outcome };

const NETWORK_OPERATIONS: ReadonlySet<Operation['op']> = new Set(['fetch', 'pull', 'push', 'forcePush']);

/**
 * Esegue un'operazione quando è il suo turno e ne restituisce l'esito, senza mai lanciare.
 * check si esegue subito prima, nello stesso turno: se lancia, l'operazione non parte.
 */
export async function perform(
  ctx: Context, operation: Operation, { check, priority = 'user' }: { check?: () => Promise<void>; priority?: Priority } = {},
): Promise<Outcome & { started: boolean }> {
  const { signal } = ctx;
  const order = ++requests; // subito: leggere il percorso può durare di più per chi ha chiesto prima
  let started = false;
  let caution: { files?: string[] } | null = null;
  const reserve = () => (caution ? { check: true as const, ...caution } : {});
  try {
    if (signal.aborted) throw cancelled();
    let key: string;
    try { key = (await repoPaths(ctx.repo.path)).commonDir; } catch {
      throw new GitError('failed', UNREADABLE);
    }
    const work = async () => {
      await check?.();
      if (signal.aborted) throw cancelled();
      started = true;
      return execute({ ...ctx, caution: (files) => { caution = files?.length ? { files } : {}; } }, operation);
    };
    background.get(key)?.abort();
    // Lo strumento di merge resta aperto finché l'utente lo usa: in coda bloccherebbe tutto il resto.
    const message = operation.op === 'mergetool' ? await unqueued(key, work)
      : await inTurn({ key, priority: NETWORK_OPERATIONS.has(operation.op) ? priority : null, order, signal }, work);
    return { ok: true, message, started, ...reserve() };
  } catch (error) {
    if (error instanceof GitError) return { ok: false, code: error.code, message: error.message, started, ...(error.uncertain ? { check: true as const } : {}), ...(error.files ? { files: error.files } : {}) };
    process.stderr.write(`Errore di un'operazione: ${error instanceof Error ? error.message : String(error)}\n`);
    return { ok: false, code: 'failed', message: 'Operazione non riuscita per un errore interno', started };
  }
}
