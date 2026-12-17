import type { Operation } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { HEADS, REMOTES, shortName, type RefRow } from './branches';
import { invalid, lines, lockFailure, unmergedNames } from './commit';
import { pendingOperation, readRefs } from './read';
import { git, GitError } from './run';
import type { Context } from './write';

export const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const remoteNames = async (path: string) => lines(await git(path, ['remote']));
/** A quale remoto va un branch che non ne segue nessuno: origin, o l'unico che c'è. */
export const defaultRemote = (remotes: readonly string[]): string | undefined => (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined);

/** Riferimento del branch corrente, anche senza commit; null con HEAD staccato. */
export async function currentRef(path: string): Promise<string | null> {
  try { return (await git(path, ['symbolic-ref', '--quiet', 'HEAD'])).trim(); } catch { return null; }
}

export async function shaOf(path: string, ref: string): Promise<string | null> {
  try { return (await git(path, ['show-ref', '--verify', '--hash', ref])).trim(); } catch { return null; }
}

export async function configValues(path: string, key: string): Promise<string[]> {
  try { return lines(await git(path, ['config', '--get-all', key])); } catch { return []; }
}

/** Nessuna operazione in sospeso e nessun file in conflitto. */
export async function requireIdle(path: string): Promise<void> {
  const pending = await pendingOperation((await repoPaths(path)).gitDir);
  if (pending) invalid(`C'è un ${pending} in sospeso: concludilo o annullalo, poi riprova`);
  const conflicted = unmergedNames(await git(path, ['ls-files', '-u', '-z']));
  if (conflicted.length) invalid(`Ci sono file in conflitto (${conflicted.join(', ')}): risolvili, poi riprova`);
}

/** HEAD, index e cartella di lavoro come li vede git; null se non si possono leggere. */
async function treeState(path: string): Promise<string | null> {
  try { return await git(path, ['status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z']); } catch { return null; }
}

/** Commit e branch di HEAD, dalle intestazioni di treeState. */
const headIn = (state: string) => state.split('\0').filter((l) => /^# branch\.(?:oid|head) /.test(l)).join('\0');

/** Perché git non ha spostato HEAD. Il testo di git vale come spiegazione solo se nulla è cambiato: più avanti possono scrivere anche gli hook. */
async function moveFailure(error: GitError, before: string | null, after: string | null, created: boolean): Promise<GitError> {
  const { stderr } = error;
  const unchanged = !created && before !== null && before === after;
  const partial = before !== null && after !== null && headIn(before) === headIn(after)
    ? 'Il branch corrente non è cambiato, ma alcuni file potrebbero essere già stati aggiornati: controlla le modifiche'
    : 'Il branch corrente e alcuni file potrebbero essere cambiati: controlla lo stato del repository';
  if (error.code === 'cancelled') return new GitError('cancelled', unchanged ? 'Operazione annullata: nulla è cambiato' : `Operazione annullata. ${partial}`, stderr);
  const locked = await lockFailure(stderr);
  if (locked) return unchanged ? locked : new GitError('locked', `Un altro processo git sta usando il repository. ${partial}`, stderr);
  if (!unchanged) return new GitError('failed', `L'operazione non è riuscita: leggi l'output di git. ${partial}`, stderr);
  // "error: …:" seguito da un file per riga, rientrato con un tab.
  const files = [...stderr.matchAll(/^error: .*:\n((?:\t.*\n)+)/gm)].flatMap((m) => lines(m[1]!).map((l) => l.slice(1)));
  if (files.length) {
    return new GitError('dirty', `Questi file verrebbero sovrascritti: ${[...new Set(files)].join(', ')}. Mettili al sicuro (commit, stash o una copia), poi riprova`, stderr);
  }
  const elsewhere = /^fatal: '.*' is already (?:checked out|used by worktree) at '(.*)'$/m.exec(stderr)?.[1];
  if (elsewhere) return new GitError('invalid', `Il branch è già aperto in un altro worktree: ${elsewhere}`, stderr);
  return new GitError('failed', 'L\'operazione non è riuscita: leggi l\'output di git', stderr);
}

interface Move {
  args: string[];
  config?: [string, string][];
  arrived(): Promise<boolean>;
  /** Nome del branch che il comando crea. */
  creates?: string;
}

/** Esegue un comando che sposta HEAD. L'esito dipende da dov'è HEAD alla fine; restituisce la nota sull'hook finale, se è fallito. */
export async function moveHead(ctx: Context, move: Move): Promise<string> {
  const { path } = ctx.repo;
  const before = await treeState(path);
  let failure: GitError | null = null;
  try { await git(path, move.args, { mode: 'write', signal: ctx.signal, onOutput: ctx.onOutput, config: move.config }); } catch (error) {
    if (!(error instanceof GitError)) throw error;
    failure = error;
  }
  // L'elenco, non la ricerca per nome: dove il disco non distingue le maiuscole troverebbe anche un altro branch.
  const created = move.creates !== undefined && (await readRefs(path)).some((r) => r.ref === `${HEADS}${move.creates}`);
  if (await move.arrived() && (created || move.creates === undefined)) {
    if (!failure) return '';
    ctx.keepOutput?.();
    ctx.caution?.();
    return ' (un hook finale è stato interrotto o è fallito: controlla l\'output)';
  }
  if (!failure) throw new GitError('failed', 'Git non ha segnalato errori ma il branch non è quello atteso: controlla lo stato del repository');
  const reason = await moveFailure(failure, before, await treeState(path), created);
  if (created) reason.message += `. Il branch "${move.creates}" è stato creato`;
  throw reason;
}

/**
 * Due branch che non possono convivere: "x" e "x/y" mai, e nomi o cartelle uguali a parte le maiuscole non su ogni disco
 * (git sposterebbe HEAD su un branch che poi elenca con le maiuscole dell'altro).
 */
function clash(a: string, b: string): boolean {
  const [x, y] = [a.split('/'), b.split('/')];
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return x[i]!.toLowerCase() === y[i]!.toLowerCase();
  }
  return true;
}

/** Un nome accettato da git e che può convivere con i branch locali. */
async function requireFreeName(path: string, name: string, refs: RefRow[]): Promise<void> {
  if (name.startsWith('-') || name === 'HEAD') invalid('Il nome del branch non è valido');
  // Con il riferimento intero git non espande espressioni come @{-1}.
  try { await git(path, ['check-ref-format', `${HEADS}${name}`]); } catch { invalid('Il nome del branch non è valido'); }
  const taken = refs.filter((r) => r.ref.startsWith(HEADS)).map((r) => shortName(r.ref)).find((local) => clash(local, name));
  if (taken === undefined) return;
  if (taken.toLowerCase() === name.toLowerCase()) invalid(`Esiste già un branch "${taken}"`);
  invalid(`Il nome è incompatibile con il branch "${taken}": le cartelle in comune devono avere le stesse maiuscole, e un branch non può essere anche una cartella`);
}

/**
 * Un branch eliminato senza git branch -d lascia la propria configurazione, e il nuovo con lo stesso nome la erediterebbe:
 * seguirebbe un altro branch, e il primo push andrebbe lì.
 */
async function clearBranchConfig(path: string, name: string): Promise<void> {
  for (const key of ['remote', 'merge', 'pushRemote'].map((k) => `branch.${name}.${k}`)) {
    try { await git(path, ['config', '--local', '--unset-all', key], { mode: 'write' }); } catch { /* di solito non c'è: decide il controllo che segue */ }
    let origin: string | undefined;
    try { origin = (await git(path, ['config', '--show-origin', '-z', '--get', key])).split('\0')[0]; } catch { /* non impostata */ }
    if (origin !== undefined) invalid(`La configurazione di git imposta già ${key} in ${origin.replace(/^file:/, '')}: il nuovo branch seguirebbe quella. Toglila, poi riprova`);
  }
}

export async function createBranchOperation(ctx: Context, op: Extract<Operation, { op: 'createBranch' }>): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const refs = await readRefs(path);
  await requireFreeName(path, op.name, refs);
  // Un branch senza commit non è tra i riferimenti, ma il nome è in uso.
  const branch = await currentRef(path);
  if (branch?.toLowerCase() === `${HEADS}${op.name}`.toLowerCase()) return invalid(`"${shortName(branch)}" è il branch corrente, che non ha ancora commit: scegli un altro nome`);
  if (SHA.test(op.from)) {
    try { await git(path, ['cat-file', '-e', `${op.from}^{commit}`]); } catch { return invalid('Il commit di partenza non esiste'); }
  } else if (!refs.some((r) => r.ref === op.from)) return invalid('Il punto di partenza non esiste: indica un branch, un tag o un commit');
  await clearBranchConfig(path, op.name);
  const note = await moveHead(ctx, {
    args: ['switch', '--no-guess', '--no-overwrite-ignore', '--no-track', '-c', op.name, op.from],
    arrived: async () => await currentRef(path) === `${HEADS}${op.name}`,
    creates: op.name,
  });
  return `Creato il branch ${op.name}${note}`;
}

export async function switchOperation(ctx: Context, op: Extract<Operation, { op: 'switch' }>): Promise<string> {
  const { path } = ctx.repo;
  await requireIdle(path);
  const refs = await readRefs(path);
  if (!refs.some((r) => r.ref === op.ref) || !(op.ref.startsWith(HEADS) || op.ref.startsWith(REMOTES))) return invalid('Il branch indicato non esiste');
  let name = shortName(op.ref);
  let args: string[] | null = null;
  if (op.ref.startsWith(REMOTES)) {
    const remote = (await remoteNames(path)).filter((r) => op.ref.startsWith(`${REMOTES}${r}/`)).sort((a, b) => b.length - a.length)[0];
    if (!remote) return invalid('Il branch appartiene a un remoto che non è più configurato');
    name = op.ref.slice(`${REMOTES}${remote}/`.length);
    const local = refs.find((r) => r.ref === `${HEADS}${name}`);
    if (local && local.upstream !== op.ref) return invalid(`Esiste già un branch locale "${name}" che non segue ${remote}/${name}`);
    if (!local) {
      await requireFreeName(path, name, refs);
      await clearBranchConfig(path, name);
      args = ['switch', '--no-guess', '--no-overwrite-ignore', '--track', '-c', name, op.ref];
    }
  }
  const ref = `${HEADS}${name}`;
  const creates = args ? name : undefined;
  if (args === null) {
    if (await currentRef(path) === ref) return `Sei già su ${name}`;
    if (name.startsWith('-')) return invalid('Il nome del branch comincia con un trattino: git non permette di passarci');
    args = ['switch', '--no-guess', '--no-overwrite-ignore', name]; // git switch accetta solo il nome breve, e lo cerca prima tra i branch
  }
  const note = await moveHead(ctx, { args, arrived: async () => await currentRef(path) === ref, creates });
  return `Ora sei su ${name}${note}`;
}

export async function mergetoolOperation(ctx: Context): Promise<string> {
  const { path } = ctx.repo;
  const conflicted = async () => unmergedNames(await git(path, ['ls-files', '-u', '-z']));
  if ((await conflicted()).length === 0) return invalid('Non ci sono file in conflitto');
  // Senza configurazione git proverebbe da sé strumenti da terminale, che qui non si possono usare.
  const configured = (await configValues(path, 'merge.tool')).length > 0;
  if (!configured && !(await configValues(path, 'merge.guitool')).length) {
    return invalid('Nessuno strumento di merge configurato: imposta merge.tool (git config --global merge.tool "nome"), poi riprova');
  }
  let failure: GitError | null = null;
  try { await git(path, ['mergetool', ...(configured ? [] : ['--gui']), '--no-prompt'], { mode: 'write', long: true, signal: ctx.signal, onOutput: ctx.onOutput }); } catch (error) {
    if (!(error instanceof GitError) || error.code === 'cancelled') throw error;
    failure = error;
  }
  const left = await conflicted();
  if (left.length) throw new GitError('failed', `Restano file in conflitto: ${left.join(', ')}`, failure?.stderr);
  return 'Conflitti risolti';
}
