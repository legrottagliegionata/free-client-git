import type { Commit, Replaced } from '../../shared/api';
import { readLog, readRefs } from './read';
import { git, GitError } from './run';

const MAX_REPLACED = 100;

type Person = NonNullable<Replaced['commits'][number]['lost']>;
/** Che cosa succederebbe ai commit di un branch remoto se il branch locale li sostituisse. */
export interface Comparison {
  /** Tutti quelli che sparirebbero sono già stati nel branch locale. */
  integrated: boolean;
  /** Quelli con lavoro di altri che il branch locale non ha, e di chi. */
  lost: Map<string, Person>;
  total: Replaced['total'];
  you: string | null;
}

const shas = (out: string) => out.split('\n').filter(Boolean);

/** Dove è stato un riferimento, fin dove il suo registro arriva. */
async function pastTips(path: string, ref: string): Promise<string[]> {
  try {
    const tips = shas(await git(path, ['log', '-g', '--format=%H', '--end-of-options', ref, '--']));
    if (!tips.length) return [];
    // La voce più vecchia ricorda anche da dove si è partiti: dopo un clone è l'unica traccia di quel punto.
    const first = await git(path, ['rev-parse', '--verify', '--quiet', `${ref}@{${tips.length}}`]).catch(() => '');
    return [...tips, ...shas(first)];
  } catch { return []; }
}

/** I commit di tip che non si raggiungono da nessuno degli altri. */
async function onlyIn(path: string, tip: string, others: readonly string[]): Promise<Set<string>> {
  return new Set(shas(await git(path, ['rev-list', '--ignore-missing', '--stdin'], { input: `${[tip, ...others.map((sha) => `^${sha}`)].join('\n')}\n` })));
}

/** Gli indirizzi con cui git firmerebbe adesso un commit; nessuno, se non sono configurati. */
async function ownEmails(path: string): Promise<string[]> {
  const found = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((name) => git(path, ['var', name]).then((text) => /<([^>]*)>/.exec(text)?.[1]?.toLowerCase(), () => undefined)));
  return found.filter((email): email is string => !!email);
}

interface Work extends Person { sha: string; ours: boolean; /** Autore, secondo e titolo: restano uguali correggendo un commit o con un rebase. */ key: string; author: string; own: boolean; merger: Person }

async function readWorks(path: string, local: string, remote: string, own: ReadonlySet<string>): Promise<Work[]> {
  const t = (await git(path, [
    'log', '-z', '--left-right', '--no-color', '--encoding=UTF-8', '--format=tformat:%H%x00%m%x00%ae%x00%ce%x00%at%x00%s%x00%an%x00%cn', `${local}...${remote}`, '--',
  ])).split('\0');
  const all: Work[] = [];
  for (let i = 0; i + 7 < t.length; i += 8) {
    const [sha, side, email, committer, date, subject, name, committerName] = t.slice(i, i + 8) as [string, string, string, string, string, string, string, string];
    const author = email.toLowerCase();
    all.push({ sha, ours: side === '<', author, own: own.has(author), key: [author, date, subject].join('\0'), name, email, merger: { name: committerName, email: committer } });
  }
  return all;
}

/** I commit che hanno un gemello dall'altra parte, con l'impronta del loro cambiamento. */
async function samePatch(path: string, local: string, remote: string): Promise<Map<string, string>> {
  const twins = shas(await git(path, ['rev-list', '--left-right', '--cherry-mark', `${local}...${remote}`])).filter((line) => line.startsWith('='));
  if (!twins.length) return new Map();
  const patches = await git(path, ['diff-tree', '--stdin', '-p', '--root', '--no-ext-diff', '--no-textconv', '--no-color'], { input: `${twins.map((line) => line.slice(1)).join('\n')}\n` });
  return new Map(shas(await git(path, ['patch-id', '--stable'], { input: patches })).map((line) => { const [id, sha] = line.split(' '); return [sha!, id!]; }));
}

/** Toglie dal gruppo un commit locale con questa chiave: ognuno ne può riprendere uno solo. */
function take(groups: Map<string, Set<Work>>, key: string, used: Set<Work>): boolean {
  for (const work of groups.get(key) ?? []) if (!used.has(work)) { used.add(work); return true; }
  return false;
}
const groupBy = (works: readonly Work[], key: (work: Work) => string) => {
  const groups = new Map<string, Set<Work>>();
  for (const work of works) groups.set(key(work), (groups.get(key(work)) ?? new Set()).add(work));
  return groups;
};

/**
 * Un commit del remoto è dell'utente se lo sono autore e committer: un proprio commit riscritto da un altro contiene anche il suo
 * lavoro. Gli altri si perdono, a meno che il branch locale non abbia lo stesso cambiamento dello stesso autore. Con lo stesso
 * autore, secondo e titolo ma un altro contenuto vale solo per ciò che è già stato nel branch locale, dove è l'utente ad averlo
 * riscritto: se non è mai passato da qui è un collega che ha corretto il proprio commit, e quello nuovo qui non c'è.
 * Solleva se uno dei commit non c'è in questa copia.
 */
export async function compareBranches(path: string, ref: string, remoteRef: string, local: string, remote: string): Promise<Comparison> {
  const emails = await ownEmails(path);
  const own = new Set(emails);
  const works = await readWorks(path, local, remote, own);
  const [added, replaced] = [works.filter((c) => c.ours), works.filter((c) => !c.ours)];
  const total = { added: added.length, replaced: replaced.length, others: 0, own: 0, unsent: added.length };
  const you = emails[0] ?? null;
  if (!replaced.length) return { integrated: true, lost: new Map(), total, you };

  const [here, there] = await Promise.all([pastTips(path, ref), pastTips(path, remoteRef)]);
  const [foreign, fresh, same] = await Promise.all([onlyIn(path, remote, [local, ...here]), onlyIn(path, local, [remote, ...there]), samePatch(path, local, remote)]);

  const patchOf = (c: Work) => `${c.author} ${same.get(c.sha)}`;
  const [byPatch, byKey] = [groupBy(added.filter((c) => same.has(c.sha)), patchOf), groupBy(added, (c) => c.key)];
  const used = new Set<Work>();
  const suspect = (c: Work) => !c.own || !own.has(c.merger.email.toLowerCase());
  // Prima i propri: un commit locale che riprende uno dei propri non può coprire anche quello di un altro.
  const ordered = [...replaced.filter((c) => !suspect(c)), ...replaced.filter(suspect)];
  const left = ordered.filter((c) => !same.has(c.sha) || !take(byPatch, patchOf(c), used)).filter((c) => foreign.has(c.sha) || !take(byKey, c.key, used));
  const lost = new Map(left.filter(suspect).map(({ sha, name, email, own: mine, merger }) => [sha, mine ? merger : { name, email }]));

  // Ciò che il remoto ha già avuto non è da inviare. Senza il suo registro si riconosce solo la versione vecchia di un commit di altri.
  const keys = new Set(replaced.map((c) => c.key));
  total.unsent = added.filter((c) => fresh.has(c.sha) && (there.length > 0 || own.has(c.merger.email.toLowerCase()) || !keys.has(c.key))).length;
  return { integrated: foreign.size === 0, lost, total: { ...total, others: lost.size, own: replaced.filter((c) => c.own && !lost.has(c.sha)).length }, you };
}

/** Commit che un push forzato del branch toglierebbe dal remoto, e quelli che vi porterebbe, secondo l'ultimo fetch. */
export async function readReplaced(path: string, ref: string): Promise<Omit<Replaced, 'destination'>> {
  const refs = await readRefs(path);
  const local = ref.startsWith('refs/heads/') ? refs.find((r) => r.ref === ref) : undefined;
  if (!local) throw new GitError('invalid', 'Il branch indicato non esiste');
  const remote = local.upstream?.startsWith('refs/remotes/') ? refs.find((r) => r.ref === local.upstream) : undefined;
  if (!remote) throw new GitError('invalid', 'Il branch non segue un branch remoto esistente');
  const only = async (of: string, not: string): Promise<Commit[]> => (await readLog(path, { ref: `${not}..${of}`, skip: 0, limit: MAX_REPLACED })).commits;
  const [listed, added, { integrated, lost, total, you }] = await Promise.all([only(remote.sha, local.sha), only(local.sha, remote.sha), compareBranches(path, ref, remote.ref, local.sha, remote.sha)]);
  return { remoteSha: remote.sha, commits: listed.map((c) => (lost.has(c.sha) ? { ...c, lost: lost.get(c.sha)! } : c)), integrated, sha: local.sha, added, total, you };
}
