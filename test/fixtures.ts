import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { STRIPPED_ENV } from '../server/git/run';
import type { RepoInfo, RepoStatus } from '../shared/api';

export interface TestRepo {
  path: string;
  remote: string | null;
  git(...args: string[]): string;
  write(file: string, text: string): void;
  commit(message: string, files?: Record<string, string>): string;
}

/**
 * Testo di un hook che aspetta la comparsa di un file, o di uno tra più file della stessa cartella. Finisce da solo se la cartella del file sparisce, e comunque dopo 60 secondi:
 * un test interrotto a metà non deve lasciare processi in giro.
 */
export const waitFor = (...files: [string, ...string[]]) =>
  `end=$(($(date +%s) + 60)); while ${files.map((file) => `[ ! -e "${file}" ]`).join(' && ')} && [ -d "${dirname(files[0])}" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 0.05; done`;

const SAVED = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES', 'GITWORKSPACES_HOME'] as const;
const saved: Record<string, string | undefined> = {};
let counter = 0;
let root: string | null = null;

// Isola i test dalla configurazione dell'utente e impedisce a git di risalire fino al repository del progetto.
function ensureRoot(): string {
  if (root) return root;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-test-')));
  for (const name of SAVED) saved[name] = process.env[name];
  const globalConfig = join(root, 'gitconfig');
  writeFileSync(globalConfig, '');
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CEILING_DIRECTORIES = dirname(root);
  process.env.GITWORKSPACES_HOME = join(root, 'home');
  return root;
}

/** Lo stato di un repository solo, letto da capo. */
export async function readStatus(repo: RepoInfo): Promise<RepoStatus> {
  // Al momento della chiamata: qualche test ricarica i moduli del server.
  const { readStatuses, StatusMemory } = await import('../server/workspace/status');
  const ws = { id: 'w1', name: 'prova', roots: [], excluded: [], extra: [], order: [], favorites: [], ticketPattern: 'x', integration: {}, done: {}, autoFetchMinutes: null };
  const lines: RepoStatus[] = [];
  await readStatuses(ws, { full: [repo], shared: [] }, new StatusMemory(), (line) => lines.push(line));
  return lines[0]!;
}

/** Ripristina l'ambiente e cancella i repository temporanei: da chiamare in afterAll. */
export function cleanupFixtures(): void {
  if (!root) return;
  for (const name of SAVED) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(root, { recursive: true, force: true });
  root = null;
}

function plainGit(cwd: string, args: string[]): string {
  const env = { ...process.env };
  for (const name of STRIPPED_ENV) delete env[name];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export async function makeRepo(opts: { remote?: boolean; branch?: string; empty?: boolean; format?: string } = {}): Promise<TestRepo> {
  const base = ensureRoot();
  const branch = opts.branch ?? 'main';
  const dir = mkdtempSync(join(base, 'repo-'));
  const path = join(dir, 'work');
  mkdirSync(path);
  const run = (...args: string[]) => plainGit(path, args);
  const format = `--object-format=${opts.format ?? 'sha1'}`;
  run('init', format, '--initial-branch', branch);
  run('config', 'user.name', 'Prova');
  run('config', 'user.email', 'prova@example.com');
  run('config', 'commit.gpgsign', 'false');

  let remote: string | null = null;
  if (opts.remote) {
    remote = join(dir, 'remote.git');
    plainGit(dir, ['init', '--bare', format, '--initial-branch', branch, remote]);
    run('remote', 'add', 'origin', remote);
  }

  const repo: TestRepo = {
    path,
    remote,
    git: (...args) => run(...args),
    write(file, text) {
      const full = join(path, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    },
    commit(message, files = { [`file-${++counter}.txt`]: message }) {
      for (const [file, text] of Object.entries(files)) repo.write(file, text);
      run('add', '-A');
      run('commit', '-m', message);
      return run('rev-parse', 'HEAD').trim();
    },
  };

  if (opts.empty) return repo;
  repo.commit('iniziale', { 'README.md': 'prova\n' });
  if (remote) run('push', '-u', 'origin', branch);
  return repo;
}
