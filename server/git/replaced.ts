import { createHash } from 'node:crypto';
import type { Commit, Lost, Replaced } from '../../shared/api';
import { readLog, readRefs } from './read';
import { git, GitError } from './run';

const MAX_REPLACED = 100;
/** Oltre, i cambiamenti non si confrontano: valgono come diversi, e si chiede una conferma in più. */
const MAX_PATCH_BYTES = 64 * 1024 * 1024;

/** Che cosa succederebbe ai commit di un branch remoto se il branch locale li sostituisse. */
export interface Comparison extends Pick<Replaced, 'integrated' | 'previous' | 'total' | 'you'> {
  /** I commit del remoto che si sostituiscono solo con una conferma, e perché. */
  lost: Map<string, Lost>;
  /** I commit locali che il remoto adesso non ha, in nessuna forma. */
  unsent: Set<string>;
}

const shas = (out: string) => out.split('\n').filter(Boolean);

/** I commit del remoto mai stati nel branch locale, per quanto il suo registro ricorda. */
async function neverHere(path: string, ref: string, local: string, remote: string): Promise<Set<string>> {
  const past = await git(path, ['log', '-g', '--format=%H', '--end-of-options', ref, '--']).then(shas, () => []);
  return new Set(shas(await git(path, ['rev-list', '--ignore-missing', '--stdin'], { input: `${[remote, `^${local}`, ...past.map((sha) => `^${sha}`)].join('\n')}\n` })));
}

/** Gli indirizzi con cui git firmerebbe adesso un commit; nessuno, se non sono configurati. */
async function ownEmails(path: string): Promise<string[]> {
  const found = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((name) => git(path, ['var', name]).then((text) => /<([^>]*)>/.exec(text)?.[1]?.toLowerCase(), () => undefined)));
  return found.filter((email): email is string => !!email);
}

interface Person { name: string; email: string }
interface Work { sha: string; ours: boolean; author: Person; committer: Person; /** Autore, secondo e titolo: di solito restano uguali correggendo un commit. */ key: string }

async function readWorks(path: string, local: string, remote: string): Promise<Work[]> {
  const t = (await git(path, [
    'log', '-z', '--left-right', '--no-color', '--encoding=UTF-8', '--format=tformat:%H%x00%m%x00%an%x00%ae%x00%cn%x00%ce%x00%at%x00%s', `${local}...${remote}`, '--',
  ])).split('\0');
  const all: Work[] = [];
  for (let i = 0; i + 7 < t.length; i += 8) {
    const [sha, side, name, email, committerName, committerEmail, date, subject] = t.slice(i, i + 8) as [string, string, string, string, string, string, string, string];
    all.push({ sha, ours: side === '<', author: { name, email }, committer: { name: committerName, email: committerEmail }, key: [email.toLowerCase(), date, subject].join('\0') });
  }
  return all;
}

/**
 * L'impronta esatta del cambiamento, spazi compresi, dei commit che forse ne hanno uno uguale dall'altra parte: git li trova da sé,
 * ma ignorando gli spazi. Contano solo le righe aggiunte e tolte, i file e i permessi: non dove sono né che cosa hanno intorno.
 */
async function exactChanges(path: string, local: string, remote: string): Promise<Map<string, string>> {
  const twins = shas(await git(path, ['rev-list', '--left-right', '--cherry-mark', `${local}...${remote}`])).filter((line) => line.startsWith('='));
  if (!twins.length) return new Map();
  const patches = await git(path, ['diff-tree', '--stdin', '--root', '-p', '--binary', '--unified=0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--format=%x00%H'], {
    input: `${twins.map((line) => line.slice(1)).join('\n')}\n`, raw: true, maxBytes: MAX_PATCH_BYTES,
  });
  if (patches.length >= MAX_PATCH_BYTES) return new Map();
  // Byte per byte: letti come testo, due caratteri di una codifica sconosciuta sembrerebbero uguali.
  return new Map(patches.toString('latin1').split(/^\0/m).slice(1).flatMap((part): [string, string][] => {
    const [sha = '', ...lines] = part.split('\n');
    const change = lines.filter((line) => line !== '' && !/^(?:index |@@ )/.test(line));
    return change.length ? [[sha, createHash('sha256').update(change.join('\n'), 'latin1').digest('hex')]] : [];
  }));
}

/**
 * Un commit del remoto si sostituisce senza chiedere solo in due casi: è dell'utente, come autore e come committer, ed è già stato nel
 * branch locale, dove è lui ad averlo riscritto o tolto; oppure tra i commit che ne prendono il posto c'è esattamente lo stesso
 * cambiamento. Solleva se uno dei commit non c'è in questa copia.
 */
export async function compareBranches(path: string, ref: string, local: string, remote: string): Promise<Comparison> {
  const [emails, works] = await Promise.all([ownEmails(path), readWorks(path, local, remote)]);
  const [added, replaced] = [works.filter((c) => c.ours), works.filter((c) => !c.ours)];
  const you = emails[0] ?? null;
  const [foreign, changes] = replaced.length ? await Promise.all([neverHere(path, ref, local, remote), exactChanges(path, local, remote)]) : [new Set<string>(), new Map<string, string>()];

  // Ognuno di quelli locali ne può riprendere uno solo.
  const unsent = new Set(added.map((c) => c.sha));
  const twinOf = (c: Work) => { const change = changes.get(c.sha); return change === undefined ? undefined : added.find((a) => unsent.has(a.sha) && changes.get(a.sha) === change); };
  const left = replaced.filter((c) => { const twin = twinOf(c); if (twin) unsent.delete(twin.sha); return !twin; });

  const mine = ({ email }: Person) => emails.includes(email.toLowerCase());
  const lost = new Map<string, Lost>();
  for (const { sha, author, committer } of left) {
    if (!mine(author)) lost.set(sha, { ...author, why: 'author' });
    else if (!mine(committer)) lost.set(sha, { ...committer, why: 'committer' });
    else if (foreign.has(sha)) lost.set(sha, { ...author, why: 'unseen' });
  }
  const keys = new Set(added.map((c) => c.key));
  return {
    integrated: foreign.size === 0, previous: left.every((c) => !lost.has(c.sha) && keys.has(c.key)), lost, unsent, you,
    total: { added: added.length, replaced: replaced.length, lost: lost.size, unsent: unsent.size },
  };
}

/** Commit che un push forzato del branch toglierebbe dal remoto, e quelli che vi porterebbe, secondo l'ultimo fetch. */
export async function readReplaced(path: string, ref: string): Promise<Omit<Replaced, 'destination' | 'warning'>> {
  const refs = await readRefs(path);
  const local = ref.startsWith('refs/heads/') ? refs.find((r) => r.ref === ref) : undefined;
  if (!local) throw new GitError('invalid', 'Il branch indicato non esiste');
  const remote = local.upstream?.startsWith('refs/remotes/') ? refs.find((r) => r.ref === local.upstream) : undefined;
  if (!remote) throw new GitError('invalid', 'Il branch non segue un branch remoto esistente');
  const only = async (of: string, not: string): Promise<Commit[]> => (await readLog(path, { ref: `${not}..${of}`, skip: 0, limit: MAX_REPLACED })).commits;
  const [commits, added, { lost, unsent, ...found }] = await Promise.all([only(remote.sha, local.sha), only(local.sha, remote.sha), compareBranches(path, ref, local.sha, remote.sha)]);
  return {
    ...found, remoteSha: remote.sha, sha: local.sha,
    commits: commits.map((c) => (lost.has(c.sha) ? { ...c, lost: lost.get(c.sha)! } : c)),
    added: added.map((c) => (unsent.has(c.sha) ? { ...c, unsent: true as const } : c)),
  };
}

/**
 * Lo stesso per un branch che non ne segue uno: partono i commit che il remoto non ha in nessun branch. tip: il branch remoto che ha già
 * quel nome, se c'è; i suoi commit che qui mancano si contano, ma non si sostituiscono.
 */
export async function readFirstPush(path: string, sha: string, remote: string, tip: string | null): Promise<Omit<Replaced, 'destination' | 'warning'>> {
  const count = async (...args: string[]) => Number(await git(path, ['rev-list', '--count', ...args]));
  const [{ commits }, added, replaced] = await Promise.all([
    readLog(path, { ref: sha, skip: 0, limit: MAX_REPLACED, notOn: remote }), count(sha, '--not', `--remotes=${remote}`), tip === null ? 0 : count(`${sha}..${tip}`),
  ]);
  return {
    remoteSha: tip, sha, commits: [], integrated: false, previous: false, you: null,
    added: commits.map((c) => ({ ...c, unsent: true as const })), total: { added, replaced, lost: 0, unsent: added },
  };
}
