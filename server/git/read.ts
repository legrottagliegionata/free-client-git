import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Commit, DiffView, FileChange, Pending, RepoInfo, RepoStatus } from '../../shared/api';
import { repoPaths } from '../workspace/discover';
import { git } from './run';

const MAX_DIFF_CHARS = 300_000;
const BINARY_SNIFF_BYTES = 8_000;

const exists = (path: string) => stat(path).then(() => true, () => false);
const mtime = (path: string) => stat(path).then((s) => s.mtimeMs, () => null);

const PENDING: [string, Exclude<Pending, null>][] = [
  ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'],
];

async function pendingOperation(gitDir: string): Promise<Pending> {
  for (const [file, name] of PENDING) if (await exists(join(gitDir, file))) return name;
  return null;
}

interface Parsed { head: string | null; branch: string | null; upstream: string | null; ahead: number; behind: number; stash: number; files: FileChange[] }

function parseStatus(out: string): Parsed {
  const s: Parsed = { head: null, branch: null, upstream: null, ahead: 0, behind: 0, stash: 0, files: [] };
  const tokens = out.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const fields = (n: number) => t.split(' ').slice(n).join(' '); // i percorsi possono contenere spazi
    if (t.startsWith('# branch.oid ')) s.head = fields(2) === '(initial)' ? null : fields(2);
    else if (t.startsWith('# branch.head ')) s.branch = fields(2) === '(detached)' ? null : fields(2);
    else if (t.startsWith('# branch.upstream ')) s.upstream = fields(2);
    else if (t.startsWith('# branch.ab ')) {
      const [ahead, behind] = t.split(' ').slice(2).map((n) => Math.abs(Number(n)));
      s.ahead = ahead ?? 0; s.behind = behind ?? 0;
    } else if (t.startsWith('# stash ')) s.stash = Number(fields(2));
    else if (t.startsWith('1 ')) s.files.push({ path: fields(8), index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('2 ')) s.files.push({ path: fields(9), old: tokens[++i]!, index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('u ')) s.files.push({ path: fields(10), index: t[2]!, worktree: t[3]! });
    else if (t.startsWith('? ')) s.files.push({ path: t.slice(2), index: '?', worktree: '?' });
  }
  return s;
}

export async function readStatus(repo: RepoInfo): Promise<RepoStatus> {
  const [out, remotes, paths] = await Promise.all([
    git(repo.path, ['status', '--porcelain=v2', '--branch', '--show-stash', '--untracked-files=all', '-z']),
    git(repo.path, ['remote']),
    repoPaths(repo.path),
  ]);
  const [pending, fetchedHere, fetchedCommon] = await Promise.all([
    pendingOperation(paths.gitDir),
    mtime(join(paths.gitDir, 'FETCH_HEAD')),
    mtime(join(paths.commonDir, 'FETCH_HEAD')),
  ]);
  const fetched = [fetchedHere, fetchedCommon].filter((t): t is number => t !== null);
  return {
    id: repo.id, ...parseStatus(out), otherAhead: 0, pending,
    lastFetch: fetched.length ? Math.max(...fetched) : null,
    hasRemote: remotes.trim() !== '',
    integration: null,
  };
}

export async function readRefs(path: string): Promise<{ ref: string; sha: string; upstream: string | null; gone: boolean; ahead: number; behind: number; date: number }[]> {
  const format = ['%(refname)', '%(objectname)', '%(*objectname)', '%(upstream)', '%(upstream:track,nobracket)', '%(creatordate:unix)'].join('%00');
  const out = await git(path, ['for-each-ref', '--sort=-creatordate', `--format=${format}`, 'refs/heads', 'refs/remotes', 'refs/tags']);
  const refs = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [ref, sha, peeled, upstream, track, date] = line.split('\0') as [string, string, string, string, string, string];
    if (/^refs\/remotes\/[^/]+\/HEAD$/.test(ref)) continue;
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
  return text.split(', ').flatMap((d) => (d.startsWith('HEAD -> ') ? ['HEAD', d.slice('HEAD -> '.length)] : [d.replace(/^tag: /, '')]));
}

export async function readLog(path: string, q: { ref: string | null; skip: number; limit: number }): Promise<{ commits: Commit[]; more: boolean }> {
  const scope = q.ref === null
    ? [...((await hasCommits(path)) ? ['HEAD'] : []), '--branches', '--remotes', '--tags']
    : ['--end-of-options', q.ref];
  const out = await git(path, [
    'log', '-z', '--date-order', '--decorate=full', `--skip=${Math.max(0, Math.trunc(q.skip))}`, `-n${Math.trunc(q.limit) + 1}`,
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

// Opzioni che rendono l'output indipendente dalla configurazione dell'utente e impediscono di scrivere l'index.
const DIFF_FLAGS = [
  '-c', 'diff.autoRefreshIndex=false', '-c', 'core.quotePath=false',
];
const DIFF_OPTIONS = [
  '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '-M',
];

export async function readCommit(path: string, sha: string): Promise<{ body: string; files: { code: string; path: string; old?: string }[] }> {
  const [body, names] = await Promise.all([
    git(path, ['show', '-s', '--format=%B', '--end-of-options', sha, '--']),
    git(path, [...DIFF_FLAGS, 'show', '--diff-merges=first-parent', ...DIFF_OPTIONS, '--format=', '--name-status', '-z', '--end-of-options', sha, '--']),
  ]);
  const t = names.split('\0');
  const files: { code: string; path: string; old?: string }[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const code = t[i]![0]!;
    if (code === 'R' || code === 'C') { files.push({ code, old: t[i + 1]!, path: t[i + 2]! }); i++; }
    else files.push({ code, path: t[i + 1]! });
  }
  return { body: body.replace(/\s+$/, ''), files };
}

function quoteName(name: string): string {
  if (!/["\\\n\t\r]/.test(name)) return name;
  const escaped = name.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

/** Diff di un file non tracciato contro un file vuoto, costruito senza toccare l'index. */
async function untrackedDiff(path: string, file: string): Promise<string> {
  const full = join(path, file);
  const info = await lstat(full);
  const head = `diff --git ${quoteName(`a/${file}`)} ${quoteName(`b/${file}`)}\n`;
  const link = info.isSymbolicLink();
  const mode = link ? '120000' : (info.mode & 0o111) !== 0 ? '100755' : '100644';
  const lead = `${head}new file mode ${mode}\n`;
  const bytes = link ? Buffer.from(await readlink(full)) : await readFile(full);
  if (bytes.length === 0) return lead;
  if (!link && bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return `${lead}Binary files /dev/null and ${quoteName(`b/${file}`)} differ\n`;
  }
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  const endsWithNewline = text.endsWith('\n');
  if (endsWithNewline) lines.pop();
  const count = lines.length === 1 ? '' : `,${lines.length}`;
  const body = lines.map((l) => `+${l}\n`).join('') + (endsWithNewline && !link ? '' : '\\ No newline at end of file\n');
  return `${lead}--- /dev/null\n+++ ${quoteName(`b/${file}`)}\n@@ -0,0 +1${count} @@\n${body}`;
}

function parseDiff(text: string): DiffView {
  const digest = createHash('sha256').update(text).digest('hex');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  const headerLines = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
  const binary = firstHunk === -1 && headerLines.some((l) => /^Binary files .* differ$/.test(l));
  const hunks: DiffView['hunks'] = [];
  if (firstHunk !== -1) {
    for (const line of lines.slice(firstHunk)) {
      if (line.startsWith('@@')) hunks.push({ header: line, lines: [] });
      else hunks.at(-1)!.lines.push(line);
    }
  }
  const header = headerLines.join('\n');
  // Si tengono solo hunk interi: un hunk spezzato non si potrebbe più applicare.
  let truncated = false;
  if (text.length > MAX_DIFF_CHARS) {
    truncated = true;
    let size = header.length + 1;
    const kept: DiffView['hunks'] = [];
    for (const h of hunks) {
      size += h.header.length + 1 + h.lines.reduce((n, l) => n + l.length + 1, 0);
      if (size > MAX_DIFF_CHARS) break;
      kept.push(h);
    }
    hunks.splice(0, hunks.length, ...kept);
  }
  return { digest, binary, truncated, header, hunks };
}

export async function readDiff(
  path: string,
  what: { sha: string } | { staged: boolean },
  file: { path: string; old?: string },
): Promise<DiffView> {
  const paths = file.old !== undefined ? [file.old, file.path] : [file.path];
  if ('sha' in what) {
    const text = await git(path, [...DIFF_FLAGS, 'show', '--diff-merges=first-parent', ...DIFF_OPTIONS, '--format=', '--end-of-options', what.sha, '--', ...paths]);
    return parseDiff(text);
  }
  if (!what.staged) {
    const untracked = await git(path, ['ls-files', '-z', '--others', '--exclude-standard', '--', file.path]);
    if (untracked !== '') return parseDiff(await untrackedDiff(path, file.path));
  }
  const text = await git(path, [...DIFF_FLAGS, 'diff', ...(what.staged ? ['--cached'] : []), ...DIFF_OPTIONS, '--', ...paths]);
  return parseDiff(text);
}
