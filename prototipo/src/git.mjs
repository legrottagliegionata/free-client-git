import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

const MAX_PROCESSES = 8;
const MAX_DIFF_CHARS = 300_000;
const SKIP_DIRS = new Set(['node_modules', 'target', 'build', 'dist', 'vendor', 'Library']);

// Variabili come GIT_DIR farebbero puntare git a un altro repository.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
Object.assign(env, {
  GIT_OPTIONAL_LOCKS: '0', // nessun lock sull'index: altri strumenti possono lavorare sul repo
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_LITERAL_PATHSPECS: '1',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
});
// Impedisce alla configurazione di un repo di avviare programmi esterni durante la lettura.
const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];

let running = 0;
const waiting = [];
async function git(cwd, args) {
  if (running >= MAX_PROCESSES) await new Promise((go) => waiting.push(go));
  else running++;
  try {
    return await new Promise((ok, ko) => {
      execFile('git', [...SAFE_CONFIG, ...args], { cwd, env, maxBuffer: 128 * 1024 * 1024, timeout: 30_000, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) ko(new Error(stderr.trim().split('\n')[0] || error.message));
          else ok(stdout);
        });
    });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

export async function gitVersion() {
  const out = await git(process.cwd(), ['--version']);
  return out.match(/(\d+)\.(\d+)/).slice(1).map(Number);
}

const exists = (path) => stat(path).then(() => true, () => false);

async function describe(root, path, dotGit) {
  let gitDir = dotGit;
  if (!(await stat(dotGit)).isDirectory()) {
    const pointer = (await readFile(dotGit, 'utf8')).match(/^gitdir: (.+?)\r?\n?$/);
    if (!pointer) return null;
    gitDir = resolve(path, pointer[1]);
    if (!(await exists(gitDir))) return null;
  }
  // Solo i worktree collegati hanno il file "commondir", che porta al repo principale.
  const common = await readFile(join(gitDir, 'commondir'), 'utf8').then((t) => resolve(gitDir, t.trim()), () => gitDir);
  const place = relative(root, dirname(path));
  return {
    id: createHash('sha256').update(path).digest('hex').slice(0, 16),
    path, gitDir, common,
    linked: common !== gitDir,
    name: basename(path),
    folder: place.split(sep).join('/') || basename(root),
  };
}

export async function discover(roots, maxDepth) {
  const found = new Map();
  async function walk(root, dir, depth) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some((e) => e.name === '.git')) {
      const repo = await describe(root, dir, join(dir, '.git')).catch(() => null);
      if (repo) found.set(repo.path, repo);
      return;
    }
    if (depth >= maxDepth) return;
    await Promise.all(entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
      .map((e) => walk(root, join(dir, e.name), depth + 1)));
  }
  for (const root of roots) await walk(root, root, 0);
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function operation(gitDir) {
  const checks = [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']];
  for (const [file, name] of checks) if (await exists(join(gitDir, file))) return name;
  return null;
}

export function parseStatus(out) {
  const s = { branch: null, upstream: null, ahead: 0, behind: 0, stash: 0, files: [] };
  const tokens = out.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const after = (n) => t.split(' ').slice(n).join(' ');
    if (t.startsWith('# branch.head ')) s.branch = after(2);
    else if (t.startsWith('# branch.upstream ')) s.upstream = after(2);
    else if (t.startsWith('# branch.ab ')) [s.ahead, s.behind] = t.split(' ').slice(2).map((n) => Math.abs(Number(n)));
    else if (t.startsWith('# stash ')) s.stash = Number(after(2));
    else if (t.startsWith('1 ')) s.files.push({ code: t.slice(2, 4), path: after(8) });
    else if (t.startsWith('2 ')) { s.files.push({ code: t.slice(2, 4), path: after(9) }); i++; } // il token dopo è il vecchio nome
    else if (t.startsWith('u ')) s.files.push({ code: 'UU', path: after(10) });
    else if (t.startsWith('? ')) s.files.push({ code: '??', path: after(1) });
  }
  return s;
}

export async function status(repo) {
  const [out, last, current, fetched] = await Promise.all([
    git(repo.path, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z']),
    git(repo.path, ['log', '-1', '--format=%ct']).catch(() => ''), // repo senza commit
    operation(repo.gitDir),
    stat(join(repo.gitDir, 'FETCH_HEAD')).then((f) => f.mtimeMs, () => null),
  ]);
  return { ...parseStatus(out), lastCommit: Number(last) || 0, operation: current, fetched };
}

export async function refs(repo) {
  const out = await git(repo.path, ['for-each-ref', '--sort=-committerdate',
    '--format=%(refname)%00%(upstream:track,nobracket)%00%(HEAD)', 'refs/heads', 'refs/remotes', 'refs/tags']);
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, track, head] = line.split('\0');
    return { name, track, head: head === '*' };
  }).filter((r) => !/^refs\/remotes\/[^/]+\/HEAD$/.test(r.name));
}

export async function log(repo, { ref, skip, limit }) {
  let scope = ['HEAD', '--branches', '--remotes', '--tags'];
  if (ref) {
    // Vale solo un riferimento esistente: così il valore non può diventare un'opzione di git.
    if (!(await refs(repo)).some((r) => r.name === ref)) throw Object.assign(new Error('riferimento sconosciuto'), { code: 400 });
    scope = [ref];
  }
  if (!(await git(repo.path, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => ''))) scope = scope.filter((s) => s !== 'HEAD');
  const out = await git(repo.path, ['log', '-z', '--date-order', '--decorate=full', `--skip=${skip}`, `-n${limit}`,
    '--format=tformat:%H%x00%P%x00%an%x00%at%x00%D%x00%s', ...scope, '--']);
  const t = out.split('\0');
  const commits = [];
  for (let i = 0; i + 5 < t.length; i += 6) {
    commits.push({ sha: t[i], parents: t[i + 1] ? t[i + 1].split(' ') : [], author: t[i + 2], date: Number(t[i + 3]), refs: t[i + 4] ? t[i + 4].split(', ') : [], subject: t[i + 5] });
  }
  return { commits, more: commits.length === limit };
}

const SHOW = ['show', '--diff-merges=first-parent', '--no-ext-diff', '--no-textconv', '--no-color', '-M'];

export async function commit(repo, sha) {
  const [body, names] = await Promise.all([
    git(repo.path, ['show', '-s', '--format=%B', sha, '--']),
    git(repo.path, [...SHOW, '--format=', '--name-status', '-z', sha, '--']),
  ]);
  const t = names.split('\0');
  const files = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const code = t[i][0];
    if (code === 'R' || code === 'C') { files.push({ code, old: t[i + 1], path: t[i + 2] }); i++; }
    else files.push({ code, path: t[i + 1] });
  }
  return { body: body.trim(), files };
}

export async function diff(repo, sha, paths) {
  const text = await git(repo.path, [...SHOW, '--format=', sha, '--', ...paths]);
  return { text: text.slice(0, MAX_DIFF_CHARS), truncated: text.length > MAX_DIFF_CHARS };
}
