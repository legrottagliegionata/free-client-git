import type { BranchInfo, GroupTarget, RepoId, RepoInfo, RepoStatus, Ticket, TicketBranch, Workspace } from '../../../../shared/api';
import { integrationName, pullsAlone, pushOf, shortRef, stateOf, stateText, type PushKind, type StateLabel } from '../core/branch-state';
import { shortBranch, titlesOf } from '../core/repos';

/** Oltre questo numero i branch solo sul remoto di un ticket stanno in una riga sola. */
const MANY_REMOTE = 3;

export interface BranchRow {
  key: string; repo: RepoInfo; name: string; place: string;
  /** Tab da aprire: il worktree in cui il branch è aperto, altrimenti il repository. */
  open: RepoId; worktree: boolean;
  branch: BranchInfo; branchName: string; remoteOnly: boolean;
  state: StateLabel; missing: string; late: string; integration: string;
  push: PushKind;
  /** Segnato concluso dall'utente: si può ripensarci. */
  marked: boolean;
  /** Il segno è appena stato tolto: se in integrazione c'è un commit simile lo dirà la prossima lettura dei ticket. */
  searching: boolean;
  label: string;
}

/** Su che cosa agiscono i pulsanti di un ticket o di un gruppo. Senza bersagli il pulsante non serve. */
export interface Actions {
  name: string;
  fetch: GroupTarget[]; pull: GroupTarget[]; push: GroupTarget[];
  /** Quanti branch l'anteprima selezionerebbe da sola; null se non si sa ancora. */
  pulls: number | null; pushes: number;
}
export interface BranchGroup extends Actions { rows: BranchRow[] }
export interface TicketCard extends Actions {
  /** Il codice, o vuoto per i branch che non ne hanno. */
  code: string; title: string; closed: boolean; repos: number;
  /** Con un nome solo i gruppi non si vedono. */
  grouped: boolean; groups: BranchGroup[];
  /** Branch solo sul remoto, quando sono troppi per stare tra gli altri. */
  remote: BranchRow[];
  /** Un branch per repository: la cartella in cui è aperto, o il repository. */
  open: { repo: RepoId; ref: string }[];
  integration: string; text: string;
}

/** Il nome del branch senza il tipo (feature/) e senza il codice: "cache-in-transazione". */
function titleOf(branch: string, code: string): string {
  const own = shortBranch(branch);
  const at = code === '' ? -1 : own.indexOf(code);
  const parts = at < 0 ? [own] : [own.slice(0, at), own.slice(at + code.length)];
  return parts.map((part) => part.replace(/^[-_./]+|[-_./]+$/g, '')).filter(Boolean).join('-');
}

/** Di più nomi, le parole con cui cominciano tutti; vuoto se non ne hanno in comune. */
function shared(titles: readonly string[]): string {
  const [first = '', ...others] = titles;
  let words = first.split('-');
  for (const title of others) {
    const own = title.split('-');
    const differs = words.findIndex((word, n) => word !== own[n]);
    if (differs >= 0) words = words.slice(0, differs);
  }
  return words.join('-');
}

/** Repository e worktree per repository principale. */
const foldersOf = (repos: readonly RepoInfo[]) => Map.groupBy(repos, (r) => r.main ?? r.id);

/**
 * Lo stato di un repository si rilegge prima dei ticket: per un branch aperto in una cartella i numeri rispetto al suo omonimo
 * sul remoto vengono da lì, così dopo un push non si legge per un momento che c'è ancora da inviare.
 */
function refreshed(branch: BranchInfo, statuses: readonly (RepoStatus | undefined)[]): BranchInfo {
  const name = shortRef(branch.ref);
  const now = statuses.find((s) => s?.error === undefined && s?.branch === name);
  if (!now?.upstream || branch.gone || now.upstream.slice(now.upstream.indexOf('/') + 1) !== name) return branch;
  const { ahead, behind } = now;
  if (branch.upstream !== null && branch.ahead === ahead && branch.behind === behind) return branch;
  const state = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : branch.missing === 0 ? 'done' : 'pushed';
  return { ...branch, upstream: `refs/remotes/${now.upstream}`, ahead, behind, state };
}

const target = (repo: RepoId, ref: string | null): GroupTarget => ({ repo, ref, sha: null });

export interface Sources { repos: readonly RepoInfo[]; status: ReadonlyMap<RepoId, RepoStatus>; done: Workspace['done'] }

export function ticketCards(tickets: readonly Ticket[], { repos, status, done }: Sources): TicketCard[] {
  const titles = titlesOf(repos);
  const byId = new Map(repos.map((r) => [r.id, r]));
  const folders = foldersOf(repos);

  const rowOf = ({ repo: id, remoteOnly, branch: told }: TicketBranch): BranchRow | null => {
    // L'elenco dei repository può essere più recente dei ticket.
    const repo = byId.get(id);
    if (!repo) return null;
    const read = remoteOnly ? told : refreshed(told, (folders.get(id) ?? []).map((r) => status.get(r.id)));
    const branchName = shortRef(read.ref);
    const integration = status.get(id)?.integration ?? null;
    // Con commit mancanti "concluso" è solo quello messo a mano: il segno, o la sua mancanza, vale subito, prima che i ticket si rileggano.
    const undecided = read.gone && (read.missing ?? 0) > 0 && (read.state === 'check' || read.state === 'done');
    const marked = undecided && Object.values(done).some((marks) => marks[read.ref] === read.sha);
    const branch: BranchInfo = undecided ? { ...read, state: marked ? 'done' : 'check' } : read;
    const state = stateOf(branch, remoteOnly);
    const linked = remoteOnly ? undefined : folders.get(id)?.find((r) => r.main !== null && (r.path === branch.worktree || status.get(r.id)?.branch === branchName));
    const { name, place } = titles.get(id)!;
    const into = integrationName(integration);
    const missing = branch.missing === null || state.kind === 'new' ? '' : branch.missing === 0 ? `tutto in ${into}` : `${branch.missing} non in ${into}`;
    const late = branch.late ? `${branch.late} dietro` : '';
    return {
      key: `${id}:${read.ref}`, repo, name, place, open: linked?.id ?? id, worktree: linked !== undefined, branch, branchName, remoteOnly, state, missing, late, integration: into,
      push: remoteOnly || status.get(id)?.hasRemote === false ? null : pushOf(branch, integration), marked, searching: undecided && !marked && read.state === 'done',
      label: [`Apri ${name}${place ? ` in ${place}` : ''}`, branchName, stateText(state), missing, late].filter(Boolean).join(', '),
    };
  };

  const actionsOf = (rows: readonly BranchRow[], name: string): Actions => {
    const local = rows.filter((r) => !r.remoteOnly);
    // Il pull porta avanti il branch aperto in una cartella: il repository o uno dei suoi worktree.
    const here = local.flatMap((row) => (folders.get(row.repo.id) ?? []).flatMap((r) => {
      const s = status.get(r.id);
      return s?.error === undefined && s?.branch === row.branchName ? [{ status: s, target: target(r.id, row.branch.ref) }] : [];
    }));
    const known = local.every((row) => folders.get(row.repo.id)?.every((r) => status.has(r.id)));
    const pushable = local.filter((r) => r.push !== null);
    return {
      name,
      fetch: [...new Set(rows.map((r) => r.repo.id))].map((id) => target(id, null)),
      pull: here.filter((h) => h.status.upstream !== null).map((h) => h.target), pulls: known ? here.filter((h) => pullsAlone(h.status)).length : null,
      push: pushable.some((r) => r.push !== 'blocked') ? pushable.map((r) => target(r.repo.id, r.branch.ref)) : [],
      pushes: pushable.filter((r) => r.push === 'ready').length,
    };
  };

  return tickets.map((ticket) => {
    const code = ticket.code ?? '';
    const all = ticket.groups.map((g) => ({ name: g.name, rows: g.branches.map(rowOf).filter((r) => r !== null) }));
    const rows = all.flatMap((g) => g.rows);
    const far = rows.filter((r) => r.remoteOnly);
    const remote = far.length > MANY_REMOTE ? far : [];
    const groups = all.map((g) => ({ name: g.name, rows: g.rows.filter((r) => !remote.includes(r)) })).filter((g) => g.rows.length)
      // Prima i branch da soli, che non hanno un'intestazione: dopo un gruppo sembrerebbero farne parte.
      .sort((a, b) => Number(a.rows.length > 1) - Number(b.rows.length > 1))
      .map((g): BranchGroup => ({ rows: g.rows, ...actionsOf(g.rows, g.name) }));
    const names = (groups.length ? groups : all).map((g) => titleOf(g.name, code));
    const title = code === '' ? 'Branch senza ticket' : shared(names) || (names.length > 1 ? `${names.length} branch diversi` : '');
    const into = [...new Set(rows.map((r) => r.integration))];
    // Di un repository che compare più volte vale la riga con il branch in locale.
    const open = new Map<RepoId, { repo: RepoId; ref: string }>();
    for (const row of [...rows.filter((r) => !r.remoteOnly), ...far]) if (!open.has(row.repo.id)) open.set(row.repo.id, { repo: row.open, ref: row.branch.ref });
    const order = [...new Set(rows.map((r) => r.repo.id))];
    return {
      ...actionsOf(rows, code || 'branch senza ticket'),
      code, title, closed: ticket.closed, repos: order.length, grouped: groups.length > 1, groups, remote,
      open: order.map((id) => open.get(id)!), integration: into.length === 1 ? into[0]! : 'integrazione',
      text: [code, title, ...rows.flatMap((r) => [r.name, r.place, r.branchName])].join(' ').toLowerCase(),
    };
  });
}

/** Branch dei ticket per repository principale e riferimento. Quelli di integrazione non ci sono. */
export function branchIndex(tickets: readonly Ticket[], { repos, status }: Omit<Sources, 'done'>): ReadonlyMap<string, BranchInfo> {
  const folders = foldersOf(repos);
  const local = tickets.flatMap((t) => t.groups.flatMap((g) => g.branches)).filter((b) => !b.remoteOnly);
  return new Map(local.map((b) => [`${b.repo}:${b.branch.ref}`, refreshed(b.branch, (folders.get(b.repo) ?? []).map((r) => status.get(r.id)))]));
}

/** Vero se il testo contiene tutte le parole cercate. */
export const matches = (text: string, query: string): boolean => query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
