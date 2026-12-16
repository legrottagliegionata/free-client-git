import type { ErrorCode, GroupAction, GroupResult, GroupRow, GroupTarget, Operation, RepoInfo, Workspace } from '../../shared/api';
import { currentRef, remoteNames, SHA, shaOf } from '../git/branch-ops';
import { HEADS, integrationRef, isProtected, MissingCache, REMOTES, scanRepo, sentUpstream, shortName, type RepoScan } from '../git/branches';
import { invalid } from '../git/commit';
import { parallel, type Outcome } from '../git/queue';
import { git, GitError } from '../git/run';
import { pullSource, pushDestination } from '../git/sync';
import { repoPaths } from './discover';

const NETWORK_PARALLEL = 4;
const UNREADABLE = 'Impossibile leggere il repository: controlla che la cartella esista ancora';
const NO_REMOTE = 'Il repository non ha un remoto';

/** Una riga dell'anteprima, con il codice d'errore che avrebbe all'esecuzione se è saltata. */
interface Assessed { row: GroupRow; code?: ErrorCode }

const skipped = (target: GroupTarget, code: ErrorCode, skip: string, commits = 0): Assessed =>
  ({ row: { target, commits, selected: false, skip, warning: null }, code });
const shown = (target: GroupTarget, commits: number, warning: string | null): Assessed =>
  ({ row: { target, commits, selected: warning === null, skip: null, warning } });

/** Il motivo scritto per l'utente; un errore di git non previsto vuol dire che il repository non si legge. */
function skippedFor(target: GroupTarget, error: unknown): Assessed {
  if (error instanceof GitError && (error.code === 'invalid' || error.code === 'noRemote')) return skipped(target, error.code, error.message);
  return skipped(target, 'failed', UNREADABLE);
}

const ACTIONS: readonly unknown[] = ['fetch', 'pull', 'push'] satisfies GroupAction[];

/** Nome completo di un branch locale, secondo le regole di git check-ref-format. */
function isBranchRef(ref: string): boolean {
  return ref.startsWith(HEADS) && !/[\0-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)|[/.]$/.test(ref);
}

/** Controlla la forma di una richiesta di gruppo. Solo l'anteprima accetta un elenco vuoto (tutto il workspace) e bersagli senza ref e sha. */
export function parseGroup(body: Record<string, unknown>, running: boolean): { action: GroupAction; targets: GroupTarget[] } {
  if (!ACTIONS.includes(body.action)) return invalid('Le azioni di gruppo sono fetch, pull e push');
  const action = body.action as GroupAction;
  if (!Array.isArray(body.targets)) return invalid('Indica l\'elenco dei repository');
  if (running && body.targets.length === 0) return invalid('Seleziona almeno una riga');
  const targets = body.targets.map((value: unknown): GroupTarget => {
    if (typeof value !== 'object' || value === null) return invalid('Un repository dell\'elenco non è valido');
    const { repo, ref, sha, ...extra } = value as Record<string, unknown>;
    if (typeof repo !== 'string' || Object.keys(extra).length) return invalid('Un repository dell\'elenco non è valido');
    if (ref !== null && (typeof ref !== 'string' || !isBranchRef(ref))) return invalid('Un branch dell\'elenco non è valido');
    if (sha !== null && (typeof sha !== 'string' || !SHA.test(sha))) return invalid('Un commit dell\'elenco non è valido');
    if (running && action !== 'fetch' && (ref === null || sha === null)) return invalid('Indica il branch e il commit mostrati nell\'anteprima');
    return { repo, ref, sha };
  });
  return { action, targets };
}

/** Un repository del workspace con la cartella che condivide con i suoi worktree; null se non si può leggere. */
interface Place { repo: RepoInfo; common: string | null }

async function placesOf(repos: RepoInfo[]): Promise<Map<string, Place>> {
  return new Map(await Promise.all(repos.map(async (repo) => {
    const common = await repoPaths(repo.path).then((p) => p.commonDir, () => null);
    return [repo.id, { repo, common }] as const;
  })));
}

const keyOf = (place: Place) => place.common ?? place.repo.id;

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(key(item)) && seen.add(key(item)));
}

async function fetchRow({ repo, common }: Place): Promise<Assessed> {
  const target: GroupTarget = { repo: repo.id, ref: null, sha: null };
  if (common === null) return skipped(target, 'failed', UNREADABLE);
  try {
    return (await remoteNames(repo.path)).length ? shown(target, 0, null) : skipped(target, 'noRemote', NO_REMOTE);
  } catch (error) { return skippedFor(target, error); }
}

async function pullRow(ws: Workspace, { repo, common }: Place, wanted: string | null): Promise<Assessed> {
  const { path } = repo;
  const target: GroupTarget = { repo: repo.id, ref: wanted, sha: null };
  if (common === null) return skipped(target, 'failed', UNREADABLE);
  try {
    const current = await currentRef(path);
    target.ref ??= current;
    if (target.ref !== null) target.sha = await shaOf(path, target.ref);
    if (current !== null && target.ref !== current) return skipped(target, 'invalid', 'Non è il branch corrente');
    const { row, name } = await pullSource(path);
    if (row.gone) return skipped(target, 'invalid', `${name} non esiste più sul remoto`);
    if (row.ahead && row.behind) return skipped(target, 'diverged', divergence(name, row), row.behind);
    if (row.behind === 0) return shown(target, 0, 'Nessun commit da ricevere secondo l\'ultimo fetch');
    // Un branch di lavoro che segue develop: il pull ci porterebbe i commit degli altri.
    const own = sentUpstream(row, await integrationRef(path, ws)).sent;
    return shown(target, row.behind, own ? null : `Il branch segue ${name}: il pull ne riceve i commit`);
  } catch (error) { return skippedFor(target, error); }
}

const divergence = (name: string, { ahead, behind }: { ahead: number; behind: number }) =>
  `Il branch e ${name} sono divergenti: ${ahead} commit solo qui, ${behind} solo sul remoto`;

/** Riga di push di un branch; null se non ha nulla da inviare. La destinazione è quella che userebbe il push vero. */
async function pushRow(repo: RepoInfo, scan: RepoScan, ref: string): Promise<Assessed | null> {
  const branch = scan.branches.find((b) => b.ref === ref)!;
  const row = scan.refs.find((r) => r.ref === ref)!;
  // Senza branch di integrazione non si sa se un branch eliminato dal remoto è concluso: si mostra, come quelli da controllare.
  const unknown = branch.state === 'pushed' && branch.gone;
  if (!unknown && !['ahead', 'diverged', 'unpublished', 'check'].includes(branch.state)) return null;
  const target: GroupTarget = { repo: repo.id, ref, sha: branch.sha };
  try {
    const { remote, branch: there, follow } = await pushDestination(repo.path, row, scan.integration);
    const name = `${remote}/${there}`;
    if (branch.state === 'diverged') return skipped(target, 'diverged', divergence(name, branch), branch.ahead);
    const exists = scan.refs.some((r) => r.ref === `${REMOTES}${name}`);
    const shielded = isProtected(`${HEADS}${there}`, scan.integration);
    const warnings: string[] = [];
    if (shielded) warnings.push(`Push diretto su ${there}`);
    if (!follow && branch.gone) warnings.push(`${name} è stato eliminato dal remoto: il push lo ricrea`);
    if (follow && !exists) warnings.push(`Mai inviato: il push crea ${name}`);
    if (follow && exists && !shielded) warnings.push(`Non segue un branch remoto: il push va su ${name}, che esiste già`);
    if (there !== shortName(ref)) warnings.push(`Il push va su ${name}, che ha un nome diverso`);
    // ↑ vale solo rispetto a un branch seguito che esiste: altrimenti si contano i commit che il remoto non ha affatto.
    const commits = !follow && !branch.gone ? branch.ahead
      : Number(await git(repo.path, ['rev-list', '--count', branch.sha, '--not', `--remotes=${remote}`]));
    return shown(target, commits, warnings.join('. ') || null);
  } catch (error) { return skippedFor(target, error); }
}

/** Righe di push di un repository: di ogni suo branch (wanted assente), di uno, o di quello corrente (null). */
async function pushRows({ repo, common }: Place, scanOf: (place: Place) => Promise<RepoScan>, wanted?: string | null): Promise<Assessed[]> {
  const target: GroupTarget = { repo: repo.id, ref: wanted ?? null, sha: null };
  if (common === null) return [skipped(target, 'failed', UNREADABLE)];
  try {
    if ((await remoteNames(repo.path)).length === 0) return [skipped(target, 'noRemote', NO_REMOTE)];
    const ref = wanted === null ? await currentRef(repo.path) : wanted;
    if (ref === null) return [skipped(target, 'invalid', 'HEAD è staccato: non c\'è un branch da inviare')];
    const scan = await scanOf({ repo, common });
    if (ref !== undefined && !scan.branches.some((b) => b.ref === ref)) {
      return [skipped({ ...target, ref }, 'invalid', wanted === null ? 'Il branch corrente non ha ancora commit' : 'Il branch non esiste più')];
    }
    const refs = ref === undefined ? scan.branches.map((b) => b.ref) : [ref];
    return (await Promise.all(refs.map((r) => pushRow(repo, scan, r)))).filter((a) => a !== null);
  } catch (error) { return [skippedFor(target, error)]; }
}

/**
 * Che cosa farebbe l'azione, riga per riga. Senza bersagli vale tutto il workspace; un bersaglio senza ref indica il branch corrente.
 * I worktree condividono riferimenti e branch: fetch e push hanno una riga sola, il pull una per ogni cartella di lavoro.
 */
export async function preview(ws: Workspace, action: GroupAction, targets: GroupTarget[], repos: RepoInfo[]): Promise<GroupRow[]> {
  const places = await placesOf(targets.length ? repos.filter((r) => targets.some((t) => t.repo === r.id)) : repos);
  const asked = targets.length ? targets.map((t) => ({ place: places.get(t.repo)!, ref: t.ref })) : null;
  const all = [...places.values()];
  const rowKey = ({ row }: Assessed) => `${keyOf(places.get(row.target.repo)!)}\0${row.target.ref}`;

  if (action === 'fetch') {
    const own = uniqueBy(asked?.map((a) => a.place) ?? all, keyOf);
    return (await Promise.all(own.map(fetchRow))).map((a) => a.row);
  }
  if (action === 'pull') {
    const rows = await Promise.all((asked ?? all.map((place) => ({ place, ref: null }))).map((a) => pullRow(ws, a.place, a.ref)));
    return uniqueBy(rows, ({ row }) => `${row.target.repo}\0${row.target.ref}`).map((a) => a.row);
  }
  const cache = await MissingCache.load();
  const scans = new Map<string, Promise<RepoScan>>();
  const scanOf = (place: Place) => {
    const scan = scans.get(keyOf(place)) ?? scanRepo(place.repo.path, ws, cache);
    scans.set(keyOf(place), scan);
    return scan;
  };
  const rows = await Promise.all(asked ? asked.map((a) => pushRows(a.place, scanOf, a.ref)) : uniqueBy(all, keyOf).map((place) => pushRows(place, scanOf)));
  await cache.save();
  return uniqueBy(rows.flat(), rowKey).map((a) => a.row);
}

/** Esegue un'operazione nella coda del suo repository; check si ripete subito prima, e se lancia l'operazione non parte. */
export type RunOperation = (repo: RepoInfo, operation: Operation, check?: () => Promise<void>) => Promise<Outcome>;

/** Parte solo ciò che l'anteprima mostrerebbe adesso, sullo stesso commit. */
async function checkPush(ws: Workspace, place: Place, cache: MissingCache, ref: string, sha: string): Promise<void> {
  let scan: RepoScan | undefined;
  const scanOf = async () => (scan ??= await scanRepo(place.repo.path, ws, cache));
  const [found] = await pushRows(place, scanOf, ref);
  if (scan && scan.branches.find((b) => b.ref === ref)?.sha !== sha) {
    throw new GitError('stale', 'Il branch è cambiato dopo l\'anteprima: nulla è stato inviato. Ricontrolla e riprova');
  }
  if (!found) throw new GitError('stale', 'Il branch non ha più nulla da inviare: ricontrolla l\'anteprima');
  if (found.code) throw new GitError(found.code, found.row.skip!);
}

async function checkPull(path: string, ref: string, sha: string): Promise<void> {
  if (await currentRef(path) !== ref || await shaOf(path, ref) !== sha) {
    throw new GitError('stale', 'Il branch corrente è cambiato dopo l\'anteprima: nulla è stato aggiornato. Ricontrolla e riprova');
  }
}

/**
 * Esegue l'azione sui bersagli scelti, uno alla volta per repository. onResult riceve una riga per ogni bersaglio diverso;
 * quelli che indicano lo stesso lavoro (lo stesso fetch, lo stesso branch da due worktree) condividono una sola esecuzione.
 */
export async function runGroup(
  ws: Workspace, action: GroupAction, targets: GroupTarget[], onResult: (result: GroupResult) => void,
  { repos, run }: { repos: RepoInfo[]; run: RunOperation },
): Promise<void> {
  const places = await placesOf(repos.filter((r) => targets.some((t) => t.repo === r.id)));
  const cache = await MissingCache.load();

  interface Work { place: Place; targets: GroupTarget[] }
  const chains = new Map<string, Map<string, Work>>(); // repository -> lavori diversi
  for (const target of uniqueBy(targets, (t) => `${t.repo}\0${t.ref}\0${t.sha}`)) {
    const place = places.get(target.repo)!;
    const chain = chains.get(keyOf(place)) ?? new Map<string, Work>();
    chains.set(keyOf(place), chain);
    const key = action === 'fetch' ? '' : `${action === 'pull' ? target.repo : ''}\0${target.ref}\0${target.sha}`;
    const work = chain.get(key) ?? { place, targets: [] };
    chain.set(key, work);
    work.targets.push(target);
  }

  const perform = ({ place, targets: [first] }: Work): Promise<Outcome> => {
    if (action === 'fetch') return run(place.repo, { op: 'fetch' });
    const [ref, sha] = [first!.ref!, first!.sha!];
    if (action === 'pull') return run(place.repo, { op: 'pull' }, () => checkPull(place.repo.path, ref, sha));
    return run(place.repo, { op: 'push', ref, sha }, () => checkPush(ws, place, cache, ref, sha));
  };
  await parallel([...chains.values()], NETWORK_PARALLEL, async (chain) => {
    for (const work of chain.values()) {
      const outcome = await perform(work);
      for (const target of work.targets) onResult({ target, ...outcome });
    }
  });
  await cache.save();
}
