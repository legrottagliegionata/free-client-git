import type { ErrorCode, GroupAction, GroupResult, GroupRow, GroupTarget, Operation, RepoInfo, Workspace } from '../../shared/api';
import { currentRef, remoteNames, SHA, shaOf } from '../git/branch-ops';
import { HEADS, isProtected, MissingCache, REMOTES, scanRepo, shortName, type RepoScan } from '../git/branches';
import { invalid } from '../git/commit';
import { UNREADABLE } from '../git/queue';
import { git, GitError } from '../git/run';
import { pullSource, pushDestination } from '../git/sync';
import { repoPaths } from './discover';

const NO_REMOTE = 'Il repository non ha un remoto';

/** Una riga dell'anteprima, con il codice d'errore che avrebbe all'esecuzione se è saltata. */
interface Assessed { row: GroupRow; code?: ErrorCode }

function assess(target: GroupTarget, row: Pick<GroupRow, 'commits' | 'selected' | 'skip' | 'warning' | 'destination'>, code?: ErrorCode): Assessed {
  const { destination, warning } = row;
  return { row: { target: { ...target, destination, warning }, ...row }, code };
}
const skipped = (target: GroupTarget, code: ErrorCode, skip: string, destination: string | null = null, commits = 0) =>
  assess(target, { commits, selected: false, skip, warning: null, destination }, code);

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
    const { repo, ref, sha, destination, warning, ...extra } = value as Record<string, unknown>;
    if (typeof repo !== 'string' || Object.keys(extra).length) return invalid('Un repository dell\'elenco non è valido');
    if (ref !== null && (typeof ref !== 'string' || !isBranchRef(ref))) return invalid('Un branch dell\'elenco non è valido');
    if (sha !== null && (typeof sha !== 'string' || !SHA.test(sha))) return invalid('Un commit dell\'elenco non è valido');
    if (running && action !== 'fetch' && (ref === null || sha === null)) return invalid('Indica il branch e il commit mostrati nell\'anteprima');
    for (const seen of [destination, warning]) {
      if (seen !== undefined && seen !== null && typeof seen !== 'string') return invalid('La destinazione o l\'avviso di una riga non sono validi');
      if (running && action !== 'fetch' && seen === undefined) return invalid('Indica la destinazione e l\'avviso mostrati nell\'anteprima');
    }
    return { repo, ref, sha, destination, warning } as GroupTarget;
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
    if ((await remoteNames(repo.path)).length === 0) return skipped(target, 'noRemote', NO_REMOTE);
    return assess(target, { commits: 0, selected: true, skip: null, warning: null, destination: null });
  } catch (error) { return skippedFor(target, error); }
}

async function pullRow({ repo, common }: Place, wanted: string | null): Promise<Assessed> {
  const { path } = repo;
  const target: GroupTarget = { repo: repo.id, ref: wanted, sha: null };
  if (common === null) return skipped(target, 'failed', UNREADABLE);
  const current = await currentRef(path);
  try {
    target.ref ??= current;
    if (target.ref !== null) target.sha = await shaOf(path, target.ref);
    if (current !== null && target.ref !== current) return skipped(target, 'stale', 'Non è il branch corrente');
    const { row, branch, name } = await pullSource(path);
    if (row.gone) return skipped(target, 'invalid', `${name} non esiste più sul remoto`, name);
    if (row.ahead && row.behind) return skipped(target, 'diverged', divergence(name, row), name, row.behind);
    // Per esempio un branch di lavoro che segue develop: il pull ci porterebbe i commit degli altri.
    const warning = branch === shortName(row.ref) ? null : `Il branch segue ${name}, che ha un nome diverso: il pull ne riceve i commit`;
    return assess(target, { commits: row.behind, selected: row.behind > 0 && warning === null, skip: null, warning, destination: name });
  } catch (error) {
    const found = skippedFor(target, error);
    // Con HEAD staccato il branch chiesto non è più quello corrente.
    return wanted !== null && current === null && found.code === 'invalid' ? { ...found, code: 'stale' } : found;
  }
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
    if (branch.state === 'diverged') return skipped(target, 'diverged', divergence(name, branch), name, branch.ahead);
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
    const warning = warnings.join('. ') || null;
    return assess(target, { commits, selected: warning === null, skip: null, warning, destination: name });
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
      return [skipped({ ...target, ref }, 'stale', wanted === null ? 'Il branch corrente non ha ancora commit' : 'Il branch non esiste più')];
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
    const rows = await Promise.all((asked ?? all.map((place) => ({ place, ref: null }))).map((a) => pullRow(a.place, a.ref)));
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
export type RunOperation = (repo: RepoInfo, operation: Operation, check?: () => Promise<void>) => Promise<Omit<GroupResult, 'target'>>;

/** Parte solo ciò che l'anteprima mostrerebbe adesso, e solo se è ciò che l'utente ha visto: stesso commit, destinazione e avviso. */
function confirm(found: Assessed | undefined, seen: GroupTarget): void {
  const stale = (what: string) => new GitError('stale', `${what}. Non è stato fatto nulla: ricontrolla l'anteprima e riprova`);
  if (!found) throw stale('Il branch non ha più nulla da inviare');
  const { row, code } = found;
  if (row.target.sha !== null && row.target.sha !== seen.sha) throw stale('Il branch è cambiato dopo l\'anteprima');
  if (code) throw new GitError(code, row.skip!);
  if (row.destination !== seen.destination) throw stale(`Dopo l'anteprima è cambiato il branch remoto, che adesso è ${row.destination}`);
  if (row.warning !== seen.warning) throw stale(`La situazione è cambiata dopo l'anteprima${row.warning === null ? '' : `: ${row.warning}`}`);
}

const MAX_OUTPUT_BYTES = 8 * 1024;

/**
 * Conserva la fine dell'output di git: righe intere, senza i passaggi intermedi delle percentuali. Solo l'ultima riga può essere
 * tagliata, se da sola supera il limite. Ogni pezzo si legge una volta e si tiene solo il necessario: una riga può essere enorme.
 */
export function outputTail(): { add(text: string): void; read(): string } {
  let lines: Buffer[] = [];
  let size = 0;
  let open = ''; // riga non ancora finita
  let rewound = false; // l'ultimo carattere era \r: se la riga continua, ricomincia da capo
  const keep = (text: string) => text.slice(-MAX_OUTPUT_BYTES); // un carattere occupa almeno un byte

  /** Le righe dalla fine, finché stanno tutte nel limite. */
  const fitting = (all: Buffer[]): Buffer[] => {
    let total = -1; // l'ultima non ha l'a capo
    let from = all.length;
    while (from > 0 && total + all[from - 1]!.length + 1 <= MAX_OUTPUT_BYTES) total += all[--from]!.length + 1;
    return all.slice(from);
  };
  const extend = (part: string) => {
    let end = part.length;
    while (end > 0 && part[end - 1] === '\r') end--;
    const text = part.slice(0, end);
    if (text !== '') {
      const last = text.lastIndexOf('\r');
      if (rewound || last !== -1) open = '';
      open += keep(text.slice(last + 1));
      if (open.length > 2 * MAX_OUTPUT_BYTES) open = keep(open);
    }
    if (part !== '') rewound = text !== part;
  };
  return {
    add(chunk) {
      const parts = chunk.split('\n');
      const rest = parts.pop()!;
      for (const part of parts) {
        extend(part);
        const line = Buffer.from(open);
        lines.push(line);
        size += line.length + 1;
        open = '';
        rewound = false;
        if (size > 4 * MAX_OUTPUT_BYTES) {
          const last = lines.at(-1)!;
          lines = fitting(lines);
          if (lines.length === 0) lines = [last];
          size = lines.reduce((n, l) => n + l.length + 1, 0);
        }
      }
      extend(rest);
    },
    read() {
      const all = [...lines, Buffer.from(open)];
      while (all.length && all.at(-1)!.toString().trim() === '') all.pop();
      const last = all.at(-1);
      if (!last) return '';
      if (last.length <= MAX_OUTPUT_BYTES) return Buffer.concat(fitting(all).flatMap((l, i) => (i ? [Buffer.from('\n'), l] : [l]))).toString().trimEnd();
      let from = last.length - MAX_OUTPUT_BYTES;
      while ((last[from]! & 0xc0) === 0x80) from++; // non a metà di un carattere
      return last.subarray(from).toString().trimEnd();
    },
  };
}

/**
 * Esegue l'azione sui bersagli scelti. onResult riceve una riga per ogni bersaglio diverso;
 * quelli che indicano lo stesso lavoro (lo stesso fetch, lo stesso branch da due worktree) condividono una sola esecuzione.
 */
export async function runGroup(
  ws: Workspace, action: GroupAction, targets: GroupTarget[], onResult: (result: GroupResult) => void,
  { repos, run }: { repos: RepoInfo[]; run: RunOperation },
): Promise<void> {
  const places = await placesOf(repos.filter((r) => targets.some((t) => t.repo === r.id)));
  const cache = await MissingCache.load();

  interface Work { place: Place; targets: GroupTarget[] }
  const works = new Map<string, Work>();
  for (const target of uniqueBy(targets, (t) => JSON.stringify(t))) {
    const place = places.get(target.repo)!;
    const { repo, ...rest } = target;
    const key = `${keyOf(place)}\0${action === 'fetch' ? '' : JSON.stringify(action === 'pull' ? target : rest)}`;
    const work = works.get(key) ?? { place, targets: [] };
    works.set(key, work);
    work.targets.push(target);
  }

  const perform = ({ place, targets: [first] }: Work): ReturnType<RunOperation> => {
    if (action === 'fetch') return run(place.repo, { op: 'fetch' });
    const [ref, sha] = [first!.ref!, first!.sha!];
    if (action === 'pull') return run(place.repo, { op: 'pull' }, async () => confirm(await pullRow(place, ref), first!));
    const scan = (p: Place) => scanRepo(p.repo.path, ws, cache);
    return run(place.repo, { op: 'push', ref, sha }, async () => confirm((await pushRows(place, scan, ref))[0], first!));
  };
  // Tutti in attesa subito: quanti lavorano insieme, e mai due sullo stesso repository, lo decide la coda.
  await Promise.all([...works.values()].map(async (work) => {
    const outcome = await perform(work);
    for (const target of work.targets) onResult({ target, ...outcome });
  }));
  await cache.save();
}
