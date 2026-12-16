import type { ErrorCode, Operation } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { createLimit, GitError, MAX_NETWORK } from './run';
import { execute, type Context } from './write';

// Un'operazione alla volta per ogni repository (e i suoi worktree): la chiave è la cartella comune di git.
const tails = new Map<string, Promise<void>>();
// Operazioni in corso che non passano dalla coda.
const outside = new Map<string, number>();
const background = new Map<string, AbortController>();

const NETWORK_OPERATIONS: ReadonlySet<Operation['op']> = new Set(['fetch', 'pull', 'push', 'forcePush']);
const acquireNetwork = createLimit(MAX_NETWORK);

/** Uno dei posti di rete di tutto il server. Va chiesto quando è il turno del repository: chi aspetta in coda non ne occupa. */
export async function withNetwork<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const release = await acquireNetwork(signal);
  try { return await work(); } finally { release(); }
}

export function enqueue<T>(commonDir: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(commonDir) ?? Promise.resolve();
  // Un'operazione fallita non blocca la successiva: la coda aspetta solo che la precedente finisca.
  const result = previous.then(work);
  const tail = result.then(() => {}, () => {});
  tails.set(commonDir, tail);
  void tail.then(() => { if (tails.get(commonDir) === tail) tails.delete(commonDir); });
  return result;
}

/**
 * Lavoro in secondo piano: parte solo se il repository è libero (altrimenti null) e si interrompe appena l'utente chiede
 * un'operazione, che non deve aspettare un fetch fermo sulla rete.
 */
export function enqueueIdle(commonDir: string, work: (signal: AbortSignal) => Promise<void>): Promise<void> | null {
  if (tails.has(commonDir) || outside.has(commonDir)) return null;
  const controller = new AbortController();
  background.set(commonDir, controller);
  return enqueue(commonDir, () => work(controller.signal)).finally(() => background.delete(commonDir));
}

async function unqueued<T>(commonDir: string, work: () => Promise<T>): Promise<T> {
  outside.set(commonDir, (outside.get(commonDir) ?? 0) + 1);
  try { return await work(); } finally {
    const left = outside.get(commonDir)! - 1;
    if (left) outside.set(commonDir, left); else outside.delete(commonDir);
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

export interface Outcome { ok: boolean; code?: ErrorCode; message: string }

/**
 * Esegue un'operazione quando è il turno del suo repository e ne restituisce l'esito, senza mai lanciare.
 * check si esegue subito prima, nello stesso turno: se lancia, l'operazione non parte.
 */
export async function perform(ctx: Context, operation: Operation, check?: () => Promise<void>): Promise<Outcome & { started: boolean }> {
  const { signal } = ctx;
  const cancelled = () => new GitError('cancelled', 'Operazione annullata');
  let turn = false;
  let started = false;
  try {
    if (signal.aborted) throw cancelled();
    let key: string;
    try { key = (await repoPaths(ctx.repo.path)).commonDir; } catch {
      throw new GitError('failed', UNREADABLE);
    }
    const run = async () => {
      await check?.();
      if (signal.aborted) throw cancelled();
      started = true;
      return execute(ctx, operation);
    };
    const work = async () => {
      if (signal.aborted) throw cancelled(); // annullata in coda: non parte mai
      turn = true;
      return NETWORK_OPERATIONS.has(operation.op) ? withNetwork(signal, run) : run();
    };
    background.get(key)?.abort();
    // Lo strumento di merge resta aperto finché l'utente lo usa: in coda bloccherebbe tutto il resto.
    const queued = operation.op === 'mergetool' ? unqueued(key, work) : enqueue(key, work);
    const cancelledInQueue = new Promise<never>((_, reject) => {
      const give = () => { if (!turn) reject(cancelled()); };
      if (signal.aborted) give(); else signal.addEventListener('abort', give, { once: true });
    });
    return { ok: true, message: await Promise.race([queued, cancelledInQueue]), started };
  } catch (error) {
    if (error instanceof GitError) return { ok: false, code: error.code, message: error.message, started };
    process.stderr.write(`Errore di un'operazione: ${error instanceof Error ? error.message : String(error)}\n`);
    return { ok: false, code: 'failed', message: 'Operazione non riuscita per un errore interno', started };
  }
}
