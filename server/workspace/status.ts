import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChangeKind, RepoId, RepoInfo, RepoStatus, Workspace } from '../../shared/api';
import { defaultRemote, remoteNames } from '../git/branch-ops';
import { completeStatus, HEADS, integrationChoices, integrationFrom, pushStates, REMOTES, type RefRow } from '../git/branches';
import { lastFetch } from '../git/last-fetch';
import { parallel } from '../git/queue';
import { countStash, gitIdentity, mergeMessage, pendingOperation, readFiles, readRefs, STASH, type Files } from '../git/read';
import { repoPaths } from './discover';
import { Memory } from './memory';

const PARALLEL = 8;

/** Ciò che solo git status sa dire di una cartella: HEAD e i file cambiati. Vale finché non cambiano il suo indice o il suo HEAD. */
export class StatusMemory extends Memory<{ turn: number; path: string; identity: string; gitDir: string; commonDir: string; stamp: string; files: Files }> {}

/** Cambia a ogni scrittura dell'indice o di HEAD, che git sostituisce ogni volta con un file nuovo. */
const stampOf = async (gitDir: string) => (await Promise.all(['index', 'HEAD'].map((name) => stat(join(gitDir, name)).then((s) => `${s.ino} ${s.mtimeMs}`, () => '-')))).join();

/**
 * Chi ha cambiato indice o HEAD dopo l'ultima lettura, e con lui chi ne condivide i riferimenti. Guarda solo le date dei file: serve a
 * ritrovare gli avvisi persi senza rileggere tutti.
 */
export async function missedChanges(memory: StatusMemory): Promise<Map<RepoId, ChangeKind>> {
  const kept = [...memory.all()];
  const moved = await Promise.all(kept.map(async ([, { path, gitDir, stamp }]) => await stampOf(gitDir) !== stamp && await stat(path).then(() => true, () => false)));
  const families = new Set(kept.filter((_, n) => moved[n]).map(([, { commonDir }]) => commonDir));
  return new Map(kept.flatMap(([id, { commonDir }], n): [RepoId, ChangeKind][] => (moved[n] ? [[id, 'refs']] : families.has(commonDir) ? [[id, 'shared']] : [])));
}

/** Ciò che un repository e i suoi worktree hanno in comune: si legge una volta per tutti. */
interface Family {
  refs: ReadonlyMap<string, RefRow>;
  stash: number;
  remotes: readonly string[];
  lastFetch: number | null;
  /** Dipende dalla scelta dell'utente, che può valere per un worktree solo. */
  integration(choices: readonly string[]): Promise<{ ref: string | null; states: Awaited<ReturnType<typeof pushStates>> }>;
}

async function readFamily(path: string, commonDir: string): Promise<Family> {
  const [rows, remotes, linked] = await Promise.all([
    readRefs(path, [STASH]), remoteNames(path), readdir(join(commonDir, 'worktrees')).catch(() => []),
  ]);
  // Il fetch lascia la sua data nella cartella git in cui è stato eseguito.
  let fetched = await lastFetch({ gitDir: commonDir, commonDir });
  for (const name of linked) fetched = await lastFetch({ gitDir: join(commonDir, 'worktrees', name), commonDir });
  const integrations = new Map<string, ReturnType<Family['integration']>>();
  return {
    refs: new Map(rows.map((row) => [row.ref, row])), remotes, lastFetch: fetched,
    stash: rows.some((row) => row.ref === STASH) ? await countStash(path) : 0,
    integration(choices) {
      const key = JSON.stringify(choices);
      const known = integrations.get(key) ?? integrationFrom(path, choices).then(async (ref) => ({ ref, states: await pushStates(path, rows, ref) }));
      integrations.set(key, known);
      return known;
    },
  };
}

export function unreadable(id: RepoId, error: string): RepoStatus {
  return {
    id, error, head: null, branch: null, upstream: null, ahead: 0, behind: 0, otherAhead: 0, files: [], stash: 0,
    pending: null, lastFetch: null, hasRemote: false, integration: null,
  };
}

const rowOf = (files: Files, family: Family) => (files.branch === null ? undefined : family.refs.get(HEADS + files.branch));
/** Il branch in uso è ancora al commit su cui sono stati confrontati i file. */
const matches = (files: Files, family: Family) => files.branch === null || (rowOf(files, family)?.sha ?? null) === files.head;
const shortUpstream = (ref: string) => (ref.startsWith(REMOTES) ? ref.slice(REMOTES.length) : ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref);

/**
 * Stato dei repository indicati, una riga alla volta appena è pronta. full: si rileggono anche i file. shared: può essere cambiato
 * solo ciò che hanno in comune con i loro worktree; git status si esegue soltanto se di quella cartella non si sa abbastanza.
 * Branch remoto e conteggi vengono sempre dai riferimenti, così una riga non dipende da come è stata letta.
 */
export async function readStatuses(
  ws: Workspace, { full, shared }: { full: readonly RepoInfo[]; shared: readonly RepoInfo[] }, memory: StatusMemory,
  write: (line: RepoStatus) => void, stopped: () => boolean = () => false,
): Promise<void> {
  // Chi legge mentre questa è in corso non si fida più di ciò che si sapeva: la sua risposta vale più di questa.
  const turn = memory.touch(full.map((r) => r.id));
  let families = new Map<string, Promise<Family>>();
  const familyOf = (path: string, commonDir: string, again = false) => {
    const known = again ? undefined : families.get(commonDir);
    const family = known ?? readFamily(path, commonDir);
    families.set(commonDir, family);
    return family;
  };

  async function line({ id, path }: RepoInfo): Promise<RepoStatus> {
    // Prima dei file: se la cartella cambia nel frattempo, la prossima lettura se ne accorge.
    const identity = await gitIdentity(path);
    let kept = memory.peek(id);
    let family = kept?.path === path && kept.identity === identity ? await familyOf(path, kept.commonDir) : null;
    if (!kept || !family || !matches(kept.files, family)) {
      const paths = await repoPaths(path);
      const stamp = await stampOf(paths.gitDir);
      const files = await readFiles(path);
      kept = { turn, path, identity, ...paths, stamp, files };
      memory.keep(id, kept);
      family = await familyOf(path, paths.commonDir);
      // Un commit arrivato tra le due letture: si rileggono i riferimenti.
      if (!matches(files, family)) family = await familyOf(path, paths.commonDir, true);
    }
    const { files, gitDir, commonDir } = kept;
    const [{ ref, states }, pending] = await Promise.all([integrationChoices(path, commonDir, ws).then(family.integration), pendingOperation(gitDir)]);
    const row = rowOf(files, family);
    const remote = defaultRemote(family.remotes);
    const message = pending === 'merge' ? await mergeMessage(gitDir) : undefined;
    return completeStatus({
      id, head: files.head, branch: files.branch, files: files.files, ...(files.staged === undefined ? {} : { staged: files.staged }), ...(message === undefined ? {} : { message }),
      ...(row ? { upstream: row.upstream && shortUpstream(row.upstream), ahead: row.ahead, behind: row.behind } : { upstream: files.upstream, ahead: 0, behind: 0 }),
      stash: family.stash, pending, lastFetch: family.lastFetch, hasRemote: family.remotes.length > 0, ...(remote === undefined ? {} : { remote }), otherAhead: 0, integration: null,
    }, states, ref);
  }

  await parallel([...full, ...shared], PARALLEL, async (repo) => {
    if (stopped()) return;
    try { await stat(repo.path); } catch { return write({ ...unreadable(repo.id, 'La cartella del repository non esiste più'), missing: true }); }
    const used = families;
    try { return write(await line(repo)); } catch { /* sotto */ }
    // Un branch o uno stash può sparire tra un comando e l'altro: si riparte da capo, una volta sola e insieme a chi ha letto le stesse cose.
    if (families === used) families = new Map();
    try { write(await line(repo)); } catch { write(unreadable(repo.id, 'Impossibile leggere lo stato del repository')); }
  });
}
