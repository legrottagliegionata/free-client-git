import { createHash } from 'node:crypto';
import { type BigIntStats } from 'node:fs';
import { lstat, open, readFile, readlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Commit, CommitDetail, CommitFile, DiffView, FileChange, Pending, Replaced, Seen, Signature } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { git, GitError } from './run';

const MAX_DIFF_CHARS = 2_000_000;
const MAX_DIFF_LINES = 50_000;
const BINARY_SNIFF_BYTES = 8_000;
// In UTF-8 un carattere occupa al massimo 4 byte: con più di così il limite è superato di sicuro, e il resto non si legge.
const MAX_DIFF_BYTES = MAX_DIFF_CHARS * 4;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

const exists = (path: string) => stat(path).then(() => true, () => false);

const PENDING: [string, Exclude<Pending, null>][] = [
  ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
];

export async function pendingOperation(gitDir: string): Promise<Pending> {
  for (const [file, name] of PENDING) if (await exists(join(gitDir, file))) return name;
  return null;
}

/** Che cosa dice git status di una cartella: ciò che dipende dal suo indice, dal suo HEAD e dai suoi file. staged: impronta di ciò che è in stage. */
export interface Files { head: string | null; branch: string | null; upstream: string | null; files: FileChange[]; staged?: string }

function parseStatus(out: string): Files {
  const s: Files = { head: null, branch: null, upstream: null, files: [] };
  const tokens = out.split('\0');
  const staged: string[] = [];
  /** Ciò che l'indice ha di ogni file: la seconda parte del segno. */
  const entry = (mode = '', blob = '') => `${mode}:${blob.slice(0, 20)}`;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const fields = (n: number) => t.split(' ').slice(n).join(' '); // i percorsi possono contenere spazi
    if (t.startsWith('# branch.oid ')) s.head = fields(2) === '(initial)' ? null : fields(2);
    else if (t.startsWith('# branch.head ')) s.branch = fields(2) === '(detached)' ? null : fields(2);
    else if (t.startsWith('# branch.upstream ')) s.upstream = fields(2);
    else if (t.startsWith('1 ')) s.files.push({ path: fields(8), index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('2 ')) s.files.push({ path: fields(9), old: tokens[++i]!, index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('u ')) s.files.push({ path: fields(10), index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('? ')) s.files.push({ path: t.slice(2), index: '?', worktree: '?' });
    // "1 XY sub mH mI mW hH hI percorso": modo e contenuto nell'indice, più i nomi. "u XY sub m1 m2 m3 mW h1 h2 h3 percorso".
    const [kind, , , , mode, , , blob, second, third] = t.split(' ');
    if (kind === '1' || kind === '2') s.files.at(-1)!.mark = entry(mode, blob);
    else if (kind === 'u') s.files.at(-1)!.mark = entry(mode, [blob, second, third].map((h) => h!.slice(0, 7)).join(''));
    else if (kind === '?') s.files.at(-1)!.mark = '';
    if (/^[12] [^.]/.test(t)) { const { path, old = '' } = s.files.at(-1)!; staged.push([t[2], mode, blob, path, old].join('\0')); }
  }
  if (staged.length) s.staged = sha256(staged.join('\0\0'));
  return s;
}

/** Ciò che un commit registrerebbe adesso, nella stessa forma dello stato. */
export async function readSeen(path: string): Promise<Seen> {
  const [{ head, branch, staged = null }, { gitDir }] = await Promise.all([readFiles(path), repoPaths(path)]);
  return { head, branch, staged, pending: await pendingOperation(gitDir) };
}

const MAX_MESSAGE = 8_000;
/** Il messaggio preparato da git per il commit che conclude un merge. */
export async function mergeMessage(gitDir: string): Promise<string | undefined> {
  const text = await readFile(join(gitDir, 'MERGE_MSG'), 'utf8').catch(() => '');
  return text.split('\n').filter((line) => !line.startsWith('#')).join('\n').trim().slice(0, MAX_MESSAGE) || undefined;
}

const MARKS_PARALLEL = 64;

/** Segno del contenuto di un file della cartella, senza leggerlo: cambia a ogni scrittura. "-" se non c'è. */
export async function workMark(path: string, file: string): Promise<string> {
  let info: BigIntStats;
  try { info = await lstat(join(path, file), { bigint: true }); } catch { return '-'; }
  return [info.size, info.mtimeNs, info.mode].map((n) => n.toString(36)).join('.');
}

/** HEAD e file cambiati di una cartella. only: solo questi percorsi. */
export async function readFiles(path: string, only: readonly string[] = []): Promise<Files> {
  const found = parseStatus(await git(path, ['-c', 'status.renames=true', '-c', `diff.orderFile=${NULL_DEVICE}`, 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z', ...(only.length ? ['--', ...only] : [])]));
  for (let n = 0; n < found.files.length; n += MARKS_PARALLEL) {
    await Promise.all(found.files.slice(n, n + MARKS_PARALLEL).map(async (f) => { f.mark = `${await workMark(path, f.path)} ${f.mark}`; }));
  }
  return found;
}

export const STASH = 'refs/stash';
/** Quante modifiche ci sono nello stash, che un repository ha in comune con i suoi worktree. */
export async function countStash(path: string): Promise<number> { return Number(await git(path, ['rev-list', '--walk-reflogs', '--count', STASH, '--'])); }

const REMOTE_HEAD = /^refs\/remotes\/[^/]+\/HEAD$/;

/** more: altri riferimenti, oltre a branch e tag. */
export async function readRefs(path: string, more: readonly string[] = []): Promise<{ ref: string; sha: string; upstream: string | null; gone: boolean; ahead: number; behind: number; date: number }[]> {
  const format = ['%(refname)', '%(objectname)', '%(*objectname)', '%(upstream)', '%(upstream:track,nobracket)', '%(creatordate:unix)'].join('%00');
  const out = await git(path, ['for-each-ref', '--sort=-creatordate', `--format=${format}`, 'refs/heads', 'refs/remotes', 'refs/tags', ...more]);
  const refs = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [ref, sha, peeled, upstream, track, date] = line.split('\0') as [string, string, string, string, string, string];
    if (REMOTE_HEAD.test(ref)) continue;
    refs.push({
      ref,
      sha: peeled || sha, // un tag annotato indica il commit, non l'oggetto tag
      upstream: upstream || null,
      gone: track === 'gone',
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      date: Number(date) || 0,
    });
  }
  return refs;
}

async function hasCommits(path: string): Promise<boolean> {
  try { await git(path, ['rev-parse', '--verify', '--quiet', 'HEAD']); return true; } catch { return false; }
}

// "HEAD -> refs/heads/x, tag: refs/tags/y, refs/remotes/o/z" diventa una lista di riferimenti completi.
function parseDecorations(text: string): string[] {
  if (!text) return [];
  return text.split(', ')
    .flatMap((d) => (d.startsWith('HEAD -> ') ? ['HEAD', d.slice('HEAD -> '.length)] : [d.replace(/^tag: /, '')]))
    .filter((r) => r === 'HEAD' || r.startsWith('refs/')); // scarta "grafted" dei cloni superficiali
}

// Con --decorate-refs la configurazione log.excludeDecoration non nasconde nulla.
const DECORATIONS = ['--decorate=full', '--decorate-refs=HEAD', '--decorate-refs=refs/heads/', '--decorate-refs=refs/remotes/', '--decorate-refs=refs/tags/'];

/**
 * Il grafo dipende solo da branch, tag, HEAD, profondità del clone e branch di integrazione, che ha il suo colore: se la loro
 * impronta non cambia, non serve rileggerlo.
 * Si legge prima del grafo: se nel frattempo cambia qualcosa, la lettura dopo se ne accorge.
 */
export async function readLogState(path: string, integration: string | null = null): Promise<{ version: string; shallow: boolean; refs: string[] }> {
  const [refs, head, { commonDir }] = await Promise.all([
    git(path, ['for-each-ref', '--sort=-creatordate', '--format=%(HEAD)%(objectname) %(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']),
    git(path, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => ''),
    repoPaths(path),
  ]);
  const grafts = await readFile(join(commonDir, 'shallow'), 'utf8').catch(() => '');
  return {
    version: sha256(refs, '\0', head, '\0', grafts, '\0', integration ?? ''), shallow: grafts.trim() !== '',
    refs: refs.split('\n').map((line) => line.slice(line.indexOf(' ', 1) + 1)).filter((ref) => /^refs\/(?:heads|remotes)\//.test(ref) && !REMOTE_HEAD.test(ref)),
  };
}

/**
 * Il commit più recente, nella storia per primi genitori del branch di integrazione, tra quelli raggiungibili da ref (null: da
 * tutti i branch). Da lì in poi il grafo li riconosce da solo.
 */
export async function readTrunk(path: string, integration: string | null, ref: string | null): Promise<string | null> {
  if (integration === null) return null;
  const tip = (await git(path, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${integration}^{commit}`])).trim();
  if (ref === null) return tip;
  const newer = (await git(path, ['rev-list', '--first-parent', '--parents', '--end-of-options', tip, `^${ref}`, '--'])).trimEnd();
  if (!newer) return tip;
  return newer.slice(newer.lastIndexOf('\n') + 1).split(' ')[1] ?? null;
}

export async function readLog(path: string, q: { ref: string | null; skip: number; limit: number }): Promise<{ commits: Commit[]; more: boolean }> {
  const scope = q.ref === null
    ? [...((await hasCommits(path)) ? ['HEAD'] : []), '--branches', '--remotes', '--tags']
    : ['--end-of-options', q.ref];
  const out = await git(path, [
    'log', '-z', '--date-order', ...DECORATIONS, '--no-color', '--encoding=UTF-8',
    `--skip=${Math.max(0, Math.trunc(q.skip))}`, `-n${Math.trunc(q.limit) + 1}`,
    '--format=tformat:%H%x00%P%x00%an%x00%at%x00%D%x00%s', ...scope, '--',
  ]);
  const t = out.split('\0');
  const commits: Commit[] = [];
  for (let i = 0; i + 5 < t.length; i += 6) {
    commits.push({
      sha: t[i]!, parents: t[i + 1] ? t[i + 1]!.split(' ') : [], author: t[i + 2]!, date: Number(t[i + 3]),
      refs: parseDecorations(t[i + 4]!), subject: t[i + 5]!,
    });
  }
  return { commits: commits.slice(0, q.limit), more: commits.length > q.limit };
}

const MAX_REPLACED = 100;

/** Il commit è già stato la punta del branch locale. Senza reflog non si può dire: vale come mai passato. */
export async function wasTipOf(path: string, ref: string, sha: string): Promise<boolean> {
  try { return (await git(path, ['log', '-g', '--format=%H', '--end-of-options', ref, '--'])).split('\n').includes(sha); } catch { return false; }
}

/** Gli indirizzi con cui git firmerebbe adesso un commit; nessuno, se non sono configurati. */
async function ownEmails(path: string): Promise<Set<string>> {
  const found = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((name) => git(path, ['var', name]).then((text) => /<([^>]*)>/.exec(text)?.[1]?.toLowerCase(), () => undefined)));
  return new Set(found.filter((email): email is string => !!email));
}

/**
 * Tra i commit che il remoto perderebbe, quelli con lavoro di altri. Uno è proprio se l'utente ne è autore e committer: un proprio
 * commit riscritto da un altro contiene anche il suo lavoro. Quello di un altro non si perde se il branch locale ha lo stesso
 * cambiamento dello stesso autore: con lo stesso contenuto, o con la stessa data e lo stesso titolo, come dopo un rebase.
 */
async function readOwners(path: string, local: string, remote: string): Promise<{ others: Map<string, string>; total: Replaced['total'] }> {
  const [own, out] = await Promise.all([ownEmails(path), git(path, [
    'log', '-z', '--left-right', '--no-color', '--encoding=UTF-8', '--format=tformat:%H%x00%m%x00%ae%x00%ce%x00%at%x00%s%x00%an%x00%cn', `${local}...${remote}`, '--',
  ])]);
  const t = out.split('\0');
  const all = [];
  for (let i = 0; i + 7 < t.length; i += 8) {
    const [sha, side, author, committer, date, subject, authorName, committerName] = t.slice(i, i + 8) as [string, string, string, string, string, string, string, string];
    all.push({ sha, ours: side === '<', author: author.toLowerCase(), committer: committer.toLowerCase(), work: [author.toLowerCase(), date, subject].join('\0'), name: own.has(author.toLowerCase()) ? committerName || committer : authorName || author });
  }
  const [added, replaced] = [all.filter((c) => c.ours), all.filter((c) => !c.ours)];
  const works = new Set(added.map((c) => c.work));
  const suspects = replaced.filter((c) => {
    if (own.has(c.author) && own.has(c.committer)) return false;
    // Riscritto da qualcuno che non è né l'autore né l'utente: data e titolo sono rimasti, il contenuto forse no.
    return (c.committer !== c.author && !own.has(c.committer)) || !works.has(c.work);
  });
  const same = suspects.length && added.length ? await samePatch(path, local, remote) : new Map<string, string>();
  const kept = new Set(added.filter((c) => same.has(c.sha)).map((c) => `${c.author} ${same.get(c.sha)}`));
  const others = suspects.filter((c) => !kept.has(`${c.author} ${same.get(c.sha)}`));
  return { others: new Map(others.map((c) => [c.sha, c.name])), total: { added: added.length, replaced: replaced.length, others: others.length } };
}

/** I commit che hanno un gemello dall'altra parte, con l'impronta del loro cambiamento. */
async function samePatch(path: string, local: string, remote: string): Promise<Map<string, string>> {
  const twins = (await git(path, ['rev-list', '--left-right', '--cherry-mark', `${local}...${remote}`])).split('\n').filter((line) => line.startsWith('='));
  if (!twins.length) return new Map();
  const patches = await git(path, ['diff-tree', '--stdin', '-p', '--root', '--no-ext-diff', '--no-textconv', '--no-color'], { input: `${twins.map((line) => line.slice(1)).join('\n')}\n` });
  return new Map((await git(path, ['patch-id', '--stable'], { input: patches })).split('\n').filter(Boolean).map((line) => { const [id, sha] = line.split(' '); return [sha!, id!]; }));
}

/**
 * Commit che un push forzato del branch toglierebbe dal remoto, e quelli che vi porterebbe, secondo l'ultimo fetch.
 * integrated: il commit remoto è già passato dal branch locale.
 */
export async function readReplaced(path: string, ref: string): Promise<Omit<Replaced, 'destination'>> {
  const refs = await readRefs(path);
  const local = ref.startsWith('refs/heads/') ? refs.find((r) => r.ref === ref) : undefined;
  if (!local) throw new GitError('invalid', 'Il branch indicato non esiste');
  const remote = local.upstream?.startsWith('refs/remotes/') ? refs.find((r) => r.ref === local.upstream) : undefined;
  if (!remote) throw new GitError('invalid', 'Il branch non segue un branch remoto esistente');
  const only = async (of: string, not: string) => (await readLog(path, { ref: `${not}..${of}`, skip: 0, limit: MAX_REPLACED })).commits;
  const [listed, added, { others, total }] = await Promise.all([only(remote.sha, local.sha), only(local.sha, remote.sha), readOwners(path, local.sha, remote.sha)]);
  const commits = listed.map((c) => (others.has(c.sha) ? { ...c, other: others.get(c.sha)! } : c));
  const integrated = commits.length === 0 || await wasTipOf(path, ref, remote.sha);
  return { remoteSha: remote.sha, commits, integrated, sha: local.sha, added, total };
}

// Opzioni che rendono l'output indipendente dalla configurazione dell'utente e impediscono di scrivere l'index.
const DIFF_FLAGS = [
  '-c', 'diff.autoRefreshIndex=false', '-c', 'core.quotePath=false', '-c', 'log.showRoot=true',
  '-c', 'diff.suppressBlankEmpty=false', '-c', 'diff.relative=false',
  // Un orderFile mancante farebbe fallire ogni diff: lo si sostituisce con un file vuoto.
  '-c', `diff.orderFile=${NULL_DEVICE}`,
];
const DIFF_OPTIONS = [
  '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--inter-hunk-context=0',
  '--diff-algorithm=myers', '--submodule=short', '-M',
];

// Con -z e queste due opzioni git scrive prima una voce ":modo modo sha sha codice" per file, poi "aggiunte TAB tolte TAB percorso" per file.
function parseFiles(out: string): CommitFile[] {
  const t = out.split('\0');
  const files = new Map<string, CommitFile>();
  for (let i = 0; i + 1 < t.length;) {
    const entry = t[i++]!;
    if (entry.startsWith(':')) {
      const code = entry.slice(entry.lastIndexOf(' ') + 1)[0]!;
      const old = code === 'R' || code === 'C' ? t[i++]! : undefined;
      const path = t[i++]!;
      files.set(path, { code, path, ...(old === undefined ? {} : { old }), added: null, removed: null });
      continue;
    }
    const [added, removed, ...rest] = entry.split('\t');
    let path = rest.join('\t'); // vuoto per una rinomina: seguono il nome vecchio e quello nuovo
    if (path === '') { path = t[i + 1]!; i += 2; }
    const file = files.get(path);
    if (file && added !== '-') { file.added = Number(added); file.removed = Number(removed); }
  }
  return [...files.values()];
}

export async function readCommit(path: string, sha: string): Promise<CommitDetail> {
  const format = ['%H', '%P', '%D', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%B'].join('%x00');
  const [about, names] = await Promise.all([
    git(path, [...DIFF_FLAGS, 'show', '-s', `--format=${format}`, ...DECORATIONS, '--encoding=UTF-8', '--end-of-options', sha, '--']),
    git(path, [...DIFF_FLAGS, 'show', '--diff-merges=first-parent', ...DIFF_OPTIONS, '--format=', '--raw', '--numstat', '-z', '--end-of-options', sha, '--']),
  ]);
  const [full, parents, refs, an, ae, at, cn, ce, ct, ...body] = about.split('\0') as [string, string, string, string, string, string, string, string, string, string];
  const signature = (name: string, email: string, date: string): Signature => ({ name, email, date: Number(date) });
  return {
    sha: full, parents: parents ? parents.split(' ') : [], refs: parseDecorations(refs), author: signature(an, ae, at), committer: signature(cn, ce, ct),
    body: body.join('\0').replace(/\s+$/, ''), files: parseFiles(names),
  };
}

// Nei nomi con virgolette, barre rovesciate o caratteri di controllo git usa la forma tra virgolette.
function quoteName(name: string): string {
  if (!/["\\\n\t\r]/.test(name)) return name;
  const escaped = name.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

const sha256 = (...parts: (string | Buffer)[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};

function emptyView(): DiffView {
  return { digest: sha256(''), binary: false, truncated: false, hunkable: false, header: '', hunks: [] };
}

/** Diff di un file non tracciato contro un file vuoto, costruito senza toccare l'index. */
async function untrackedDiff(path: string, file: string): Promise<DiffView> {
  const full = join(path, file);
  const info = await lstat(full);
  if (info.isDirectory()) return emptyView();
  const link = info.isSymbolicLink();
  /** Impronta di un file letto solo in parte: viene da dimensione e data. */
  let stampOfPart: string | null = null;
  const mode = link ? '120000' : (info.mode & 0o111) !== 0 ? '100755' : '100644';
  const lead = `diff --git ${quoteName(`a/${file}`)} ${quoteName(`b/${file}`)}\nnew file mode ${mode}\n`;
  const target = quoteName(`b/${file}`);
  let bytes: Buffer;
  let prefix = Buffer.alloc(0);
  if (link) bytes = Buffer.from(await readlink(full));
  else {
    const handle = await open(full, 'r');
    try {
      prefix = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, info.size));
      await handle.read(prefix, 0, prefix.length, 0);
      const stamp = (extra: string) => sha256(extra, `${info.size}:${info.mtimeMs}:`, prefix);
      if (prefix.includes(0)) {
        const view = parseDiff(Buffer.from(`${lead}Binary files /dev/null and ${target} differ\n`), [file]);
        return { ...view, digest: stamp('binary') };
      }
      if (info.size > MAX_DIFF_BYTES) {
        const part = Buffer.alloc(MAX_DIFF_BYTES);
        const { bytesRead } = await handle.read(part, 0, part.length, 0);
        // Mai a metà di un carattere: si toglie l'ultimo, che può non essere intero.
        let end = bytesRead;
        while (end > 0 && (part[end - 1]! & 0xc0) === 0x80) end--;
        bytes = part.subarray(0, Math.max(0, end - 1));
        stampOfPart = stamp('large');
      } else bytes = await handle.readFile();
    } finally { await handle.close(); }
  }
  if (bytes.length === 0) return parseDiff(Buffer.from(lead), [file]);
  const lines: Buffer[] = [];
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf(0x0a, start);
    lines.push(bytes.subarray(start, end === -1 ? bytes.length : end));
    start = end === -1 ? bytes.length : end + 1;
  }
  const endsWithNewline = bytes[bytes.length - 1] === 0x0a && !link;
  const count = lines.length === 1 ? '' : `,${lines.length}`;
  const body = Buffer.concat(lines.flatMap((l) => [Buffer.from('+'), l, Buffer.from('\n')]));
  const tail = endsWithNewline ? '' : '\\ No newline at end of file\n';
  const view = parseDiff(Buffer.concat([Buffer.from(`${lead}--- /dev/null\n+++ ${target}\n@@ -0,0 +1${count} @@\n`), body, Buffer.from(tail)]), [file]);
  // Quante righe ha in tutto, l'intestazione non lo sa.
  return stampOfPart === null ? view : { ...view, digest: stampOfPart, truncated: true, hunkable: false, hunks: view.hunks.map((h) => ({ ...h, header: '@@ -0,0 +1,… @@' })) };
}

interface Section { head: string; header: string[]; hunks: { header: string; lines: string[] }[]; combined: boolean }

function splitSections(lines: string[]): Section[] {
  const sections: Section[] = [];
  for (const line of lines) {
    const start = /^diff --(git|cc|combined) /.exec(line);
    // Dentro un hunk ogni riga comincia con spazio, + - o barra rovesciata: "diff --" apre sempre una sezione.
    if (start) sections.push({ head: line, header: [], hunks: [], combined: start[1] !== 'git' });
    else {
      const section = sections.at(-1);
      if (!section) continue;
      if (line.startsWith('@@')) section.hunks.push({ header: line, lines: [] });
      else if (section.hunks.length) section.hunks.at(-1)!.lines.push(line);
      else section.header.push(line);
    }
  }
  return sections;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder('utf-8', { ignoreBOM: true });

/** Ciò che sta nei limiti, tagliando tra una riga e l'altra; solo della prima riga, se da sola è troppo lunga, si tiene l'inizio. */
function firstPart(hunks: DiffView['hunks']): { hunks: DiffView['hunks']; truncated: boolean } {
  let [chars, lines] = [0, 0];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h]!;
    chars += hunk.header.length + 1;
    for (let n = 0; n < hunk.lines.length; n++) {
      chars += hunk.lines[n]!.length + 1;
      lines++;
      if (chars <= MAX_DIFF_CHARS && lines <= MAX_DIFF_LINES) continue;
      const only = hunk.lines[0]!;
      // Un carattere può occupare due unità: se il taglio cade in mezzo si torna indietro di una.
      const end = MAX_DIFF_CHARS - Number(/[\uD800-\uDBFF]/.test(only[MAX_DIFF_CHARS - 1] ?? ''));
      const kept = lines === 1 ? [only.slice(0, end)] : hunk.lines.slice(0, n);
      return { hunks: [...hunks.slice(0, h), ...(kept.length ? [{ ...hunk, lines: kept }] : [])], truncated: true };
    }
  }
  return { hunks, truncated: false };
}

function parseDiff(raw: Buffer, wanted: string[]): DiffView {
  const digest = sha256(raw);
  let text: string;
  let validUtf8 = true;
  try { text = utf8.decode(raw); } catch { text = lossy.decode(raw); validUtf8 = false; }
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();

  // La ricerca per percorso può restituire anche altri file (una cartella che prende il posto di un file).
  const names = new Set<string>();
  for (const x of wanted) {
    names.add(`diff --cc ${quoteName(x)}`); names.add(`diff --combined ${quoteName(x)}`);
    for (const y of wanted) names.add(`diff --git ${quoteName(`a/${x}`)} ${quoteName(`b/${y}`)}`);
  }
  const sections = splitSections(lines).filter((s) => names.has(s.head));
  const header = sections.flatMap((s) => [s.head, ...s.header]).join('\n');
  const binary = sections.some((s) => s.hunks.length === 0 && s.header.some((l) => /^Binary files(?: .*)? differ$/.test(l)));
  const hunks = sections.flatMap((s) => s.hunks);
  const hunkable = validUtf8 && sections.length === 1 && !sections[0]!.combined && !binary && !/\b160000\b/.test(header);

  const shown = firstPart(hunks);
  return { digest, binary, truncated: shown.truncated, hunkable: hunkable && !shown.truncated, header, hunks: shown.hunks };
}

export async function readDiff(
  path: string,
  what: { sha: string } | { staged: boolean },
  file: { path: string; old?: string },
): Promise<DiffView> {
  // status elenca un repository annidato non tracciato come "cartella/": non c'è nulla da mostrare.
  if (file.path.endsWith('/')) return emptyView();
  const paths = file.old !== undefined ? [file.old, file.path] : [file.path];
  // Di più non si mostrerebbe comunque.
  const run = (args: string[]) => git(path, [...DIFF_FLAGS, ...args], { raw: true, maxBytes: MAX_DIFF_BYTES });
  if ('sha' in what) {
    return parseDiff(await run(['show', '--diff-merges=first-parent', ...DIFF_OPTIONS, '--format=', '--encoding=UTF-8', '--end-of-options', what.sha, '--', ...paths]), paths);
  }
  if (!what.staged) {
    const untracked = await git(path, ['ls-files', '-z', '--others', '--exclude-standard', '--', file.path]);
    if (untracked.split('\0').includes(file.path)) return untrackedDiff(path, file.path);
  }
  return parseDiff(await run(['diff', ...(what.staged ? ['--cached'] : []), ...DIFF_OPTIONS, '--', ...paths]), paths);
}
