import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { git, GitError } from '../server/git/run';
import { cleanupFixtures, makeRepo, type TestRepo } from './fixtures';

const touched = ['GIT_DIR', 'GIT_SSH_COMMAND'];
const before: Record<string, string | undefined> = {};
let repo: TestRepo;

beforeAll(() => { for (const name of touched) before[name] = process.env[name]; });
beforeEach(async () => { repo = await makeRepo(); });
afterEach(() => {
  for (const name of touched) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
});
afterAll(cleanupFixtures);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('esecutore git', () => {
  it('non eredita GIT_DIR ma conserva GIT_SSH_COMMAND', async () => {
    process.env.GIT_DIR = '/altrove'; process.env.GIT_SSH_COMMAND = 'ssh -v';
    expect((await git(repo.path, ['rev-parse', '--show-toplevel'])).trim()).toBe(realpathSync(repo.path));
    expect(await git(repo.path, ['-c', 'alias.e=!printenv GIT_SSH_COMMAND', 'e'])).toBe('ssh -v\n');
  });

  it('non avvia più di 8 processi insieme', async () => {
    const script = join(repo.path, '..', 'conta.sh');
    const log = join(repo.path, '..', 'conta.log');
    writeFileSync(script, `echo s >> '${log}'\nsleep 0.3\necho e >> '${log}'\n`);
    await Promise.all(Array.from({ length: 20 }, () => git(repo.path, ['-c', `alias.c=!sh '${script}'`, 'c'])));
    let attivi = 0, massimo = 0;
    for (const riga of readFileSync(log, 'utf8').trim().split('\n')) {
      attivi += riga === 's' ? 1 : -1;
      massimo = Math.max(massimo, attivi);
    }
    expect(massimo).toBe(8);
  });

  it('riconosce index.lock e non lo elimina', async () => {
    repo.write('.git/index.lock', ''); repo.write('f', '2');
    await expect(git(repo.path, ['add', 'f'], { mode: 'write' })).rejects.toMatchObject({ code: 'locked' });
    expect(existsSync(join(repo.path, '.git/index.lock'))).toBe(true);
  });

  it('interrompe anche i processi figli degli hook', async () => {
    const pidFile = join(repo.path, '..', 'hook.pid');
    const hook = join(repo.path, '.git/hooks/pre-commit');
    mkdirSync(join(repo.path, '.git/hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nsleep 60 &\necho $! > '${pidFile}'\nwait\n`);
    chmodSync(hook, 0o755);
    repo.write('f', '1'); repo.git('add', 'f');

    const controller = new AbortController();
    const result = git(repo.path, ['commit', '-m', 'x'], { mode: 'write', signal: controller.signal }).catch((e) => e);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(alive(pid)).toBe(true);
    controller.abort();
    const errore = await result;
    expect(errore).toBeInstanceOf(GitError);
    expect(errore.code).toBe('cancelled');
    let sleepAncoraVivo = true;
    for (let i = 0; i < 40 && sleepAncoraVivo; i++) { sleepAncoraVivo = alive(pid); if (sleepAncoraVivo) await sleep(50); }
    expect(sleepAncoraVivo).toBe(false);
  });

  it('non resta in attesa di una passphrase sul terminale', async () => {
    const ssh = join(repo.path, '..', 'ssh.sh');
    writeFileSync(ssh, '#!/bin/sh\nread risposta < /dev/tty\n');
    chmodSync(ssh, 0o755);
    process.env.GIT_SSH_COMMAND = ssh;
    const inizio = Date.now();
    await expect(git(repo.path, ['ls-remote', 'ssh://esempio.invalid/repo'])).rejects.toBeInstanceOf(GitError);
    expect(Date.now() - inizio).toBeLessThan(5000);
  });
});
