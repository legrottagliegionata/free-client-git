import type { BranchInfo, RepoInfo, Ticket, TicketBranch, Workspace } from '../../shared/api';
import { MissingCache, scanRepo, shortName, type RepoScan } from '../git/branches';
import { GitError } from '../git/run';

function compile(source: string): RegExp {
  try {
    return new RegExp(source);
  } catch (error) {
    throw new GitError('invalid', `L'espressione dei ticket non è valida: ${(error as Error).message}`);
  }
}

interface Scanned { repo: RepoInfo; scan: RepoScan }
interface Draft { code: string | null; groups: Map<string, TicketBranch[]> }

/**
 * Ticket del workspace: i branch locali raggruppati per codice e poi per nome, nell'ordine dei repository.
 * I worktree collegati condividono i branch del repository principale, quindi non si leggono a parte.
 */
export async function buildTickets(ws: Workspace, repos: RepoInfo[]): Promise<Ticket[]> {
  const pattern = compile(ws.ticketPattern);
  const codeOf = (name: string) => {
    const matched = pattern.exec(name)?.[0];
    return matched ? matched : null;
  };
  const cache = await MissingCache.load();

  const scanned = (await Promise.all(repos.filter((r) => r.main === null).map(async (repo): Promise<Scanned | null> => {
    // Un repository che non risponde non deve nascondere gli altri: il suo errore lo mostra già lo stato.
    try { return { repo, scan: await scanRepo(repo.path, ws, cache) }; } catch { return null; }
  }))).filter((s): s is Scanned => s !== null);

  const drafts = new Map<string | null, Draft>();
  const add = (repo: RepoInfo, branch: BranchInfo, remoteOnly: boolean) => {
    const code = codeOf(shortName(branch.ref));
    const draft = drafts.get(code) ?? { code, groups: new Map<string, TicketBranch[]>() };
    drafts.set(code, draft);
    const name = shortName(branch.ref);
    draft.groups.set(name, [...(draft.groups.get(name) ?? []), { repo: repo.id, remoteOnly, branch }]);
  };

  for (const { repo, scan } of scanned) {
    for (const branch of scan.branches) if (branch.ref !== scan.counterpart) add(repo, branch, false);
  }
  // Il remoto si guarda solo per i ticket che l'utente ha già in locale.
  const mine = new Set([...drafts.keys()].filter((c): c is string => c !== null));
  const remote = await Promise.all(scanned.map(async ({ repo, scan }) => {
    try { return { repo, branches: await scan.remoteOnly((name) => mine.has(codeOf(name) ?? '')) }; } catch { return { repo, branches: [] }; }
  }));
  for (const { repo, branches } of remote) for (const branch of branches) add(repo, branch, true);

  await cache.save();

  const tickets = [...drafts.values()].map((d): Ticket => {
    const groups = [...d.groups].map(([name, branches]) => ({ name, branches }));
    const closed = groups.every((g) => g.branches.every((b) => b.branch.state === 'done'));
    return { code: d.code, closed, groups };
  });
  // Prima i ticket aperti con codice, poi i branch senza codice, in fondo i conclusi.
  const rank = (t: Ticket) => (t.closed ? 2 : t.code === null ? 1 : 0);
  return tickets.sort((a, b) => rank(a) - rank(b));
}
