import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { git, GitError, SilentError, stopNow, stopTimes } from '../server/git/run';
import { cleanupFixtures, makeRepo, waitFor, type TestRepo } from './fixtures';

const touched = ['GIT_DIR', 'GIT_SSH_COMMAND', 'GIT_TRACE2_REDACT', 'SSH_AUTH_SOCK'];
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

  it('con raw restituisce i byte esatti dell\'output', async () => {
    const bytes = Buffer.from([0x70, 0x65, 0x72, 0x63, 0x68, 0xe9, 0x0a]);
    writeFileSync(join(repo.path, 'latin1.txt'), bytes);
    const out = await git(repo.path, ['hash-object', '--stdin'], { raw: true, input: '' });
    expect(Buffer.isBuffer(out)).toBe(true);
    const cat = await git(repo.path, ['cat-file', '-p', repo.git('hash-object', '-w', 'latin1.txt').trim()], { raw: true });
    expect(cat.equals(bytes)).toBe(true);
    expect(typeof (await git(repo.path, ['rev-parse', 'HEAD']))).toBe('string');
  });

  it.skipIf(process.platform === 'win32')('commit lunghi e strumenti di merge aperti hanno posti loro: le letture ne trovano sempre uno', async () => {
    const stop = new AbortController();
    const long = Array.from({ length: 12 }, () => git(repo.path, ['-c', 'alias.s=!sleep 20', 's'], { mode: 'write', long: true, signal: stop.signal }).catch(() => {}));
    await sleep(200);
    const start = Date.now();
    for (let i = 0; i < 5; i++) await git(repo.path, ['status']);
    expect(Date.now() - start).toBeLessThan(1_000);
    stop.abort();
    await Promise.all(long);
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

  it('con molti comandi di rete fermi un comando locale trova sempre posto', async () => {
    const stop = new AbortController();
    const stuck = Array.from({ length: 10 }, () => git(repo.path, ['-c', 'alias.s=!sleep 5', 's'], { network: true, signal: stop.signal }).catch((e) => e));
    await sleep(200);
    const start = Date.now();
    await git(repo.path, ['rev-parse', 'HEAD']);
    expect(Date.now() - start).toBeLessThan(1500);
    stop.abort();
    for (const error of await Promise.all(stuck)) expect(error).toMatchObject({ code: 'cancelled' });
  });

  it('con un limite di silenzio ferma chi non scrive più, non chi continua a scrivere', async () => {
    const start = Date.now();
    await expect(git(repo.path, ['-c', 'alias.s=!echo inizio; sleep 5', 's'], { silentMs: 400 })).rejects.toBeInstanceOf(SilentError);
    expect(Date.now() - start).toBeLessThan(2500);
    const talking = 'alias.s=!for i in 1 2 3 4 5; do echo $i >&2; sleep 0.2; done';
    await expect(git(repo.path, ['-c', talking, 's'], { silentMs: 700 })).resolves.toBe('');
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
    // Un processo in background di una shell ignora SIGINT.
    Object.assign(stopTimes, { ask: 500, insist: 300 });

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

  it('annulla subito una chiamata in coda senza aspettare un posto libero', async () => {
    const occupati = Array.from({ length: 8 }, () => git(repo.path, ['-c', 'alias.d=!sleep 1', 'd']));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const inizio = Date.now();
    await expect(git(repo.path, ['status'], { signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
    expect(Date.now() - inizio).toBeLessThan(700);
    await Promise.all(occupati);
    expect((await git(repo.path, ['rev-parse', 'HEAD'])).length).toBe(41); // i posti si liberano ancora
  });

  it('non resta in attesa dei processi in background di un hook dopo la fine di git', async () => {
    const hook = join(repo.path, '.git/hooks/post-commit');
    mkdirSync(join(repo.path, '.git/hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nsleep 6 &\n');
    chmodSync(hook, 0o755);
    repo.write('f', '1'); repo.git('add', 'f');
    const inizio = Date.now();
    await git(repo.path, ['commit', '-m', 'x'], { mode: 'write' });
    expect(Date.now() - inizio).toBeLessThan(3000);
  });

  it('se git ha già finito con successo, un annullamento tardivo non lo trasforma in errore', async () => {
    const hook = join(repo.path, '.git/hooks/post-commit');
    mkdirSync(join(repo.path, '.git/hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho pronto\nsleep 6 &\n');
    chmodSync(hook, 0o755);
    repo.write('f', '1'); repo.git('add', 'f');
    const controller = new AbortController();
    await git(repo.path, ['commit', '-m', 'tardivo'], {
      mode: 'write', signal: controller.signal,
      onOutput: (text) => { if (text.includes('pronto')) setTimeout(() => controller.abort(), 150); },
    });
    await sleep(300);
    expect(repo.git('log', '-1', '--format=%s').trim()).toBe('tardivo');
  });

  describe('un\'interruzione lascia agli hook il tempo di rimettere a posto', () => {
    const times = { ...stopTimes };
    afterEach(() => { Object.assign(stopTimes, times); });
    /** Come lint-staged: mette da parte ciò che non è in stage, e lo rimette alla fine o se lo si interrompe. */
    const lint = (signals: string, back: string) => {
      const file = join(repo.path, 'altro.txt');
      const hook = join(repo.path, '.git/hooks/pre-commit');
      mkdirSync(join(repo.path, '.git/hooks'), { recursive: true });
      writeFileSync(hook, `#!/bin/sh\nback() { ${back}; mv '${file}.via' '${file}'; echo rimesso; exit 1; }\ntrap ${signals}\nmv '${file}' '${file}.via'\necho pronto\n${waitFor(join(repo.path, '.git', 'mai'))}\n`);
      chmodSync(hook, 0o755);
      repo.write('f', '1');
      repo.git('add', 'f');
      repo.write('altro.txt', 'ore di lavoro\n');
      return file;
    };
    const interrupted = async (options: { force?: number } = {}) => {
      const controller = new AbortController();
      let output = '';
      let asked = 0;
      const error = await git(repo.path, ['commit', '-m', 'x'], {
        mode: 'write', signal: controller.signal,
        onOutput: (text) => { output += text; if (!asked && output.includes('pronto')) { asked = Date.now(); controller.abort(); if (options.force !== undefined) setTimeout(() => stopNow(controller.signal), options.force); } },
      }).catch((e: unknown) => e as GitError);
      return { error: error as GitError, output, ms: Date.now() - asked };
    };

    it.each([['SIGINT', 'back INT'], ['SIGTERM', "'' INT; trap back TERM"]])('chi rimette tutto al segnale %s ci riesce, e il risultato arriva solo dopo', async (_name, signals) => {
      stopTimes.ask = 700;
      const file = lint(signals, 'sleep 0.4');
      const { error, output } = await interrupted();
      expect([error.code, existsSync(file) && readFileSync(file, 'utf8')]).toEqual(['cancelled', 'ore di lavoro\n']);
      expect(output).toContain('rimesso');
    });

    it('a chi è lento non si toglie il tempo: si aspetta tutto il gruppo, non solo git', async () => {
      const file = lint('back INT', 'sleep 3.5');
      const { error, ms } = await interrupted();
      expect([error.code, existsSync(file), ms > 3_400, ms < 8_000]).toEqual(['cancelled', true, true, true]);
    });

    it('chi ignora i segnali si ferma comunque, dopo il tempo concesso; subito se lo si chiede', async () => {
      Object.assign(stopTimes, { ask: 600, insist: 300 });
      const file = lint("'' INT TERM", ':');
      const { error, ms } = await interrupted();
      expect([error.code, existsSync(file), ms >= 900, ms < 3_000]).toEqual(['cancelled', false, true, true]);
      Object.assign(stopTimes, times);
      rmSync(`${file}.via`);
      lint("'' INT TERM", ':');
      expect((await interrupted({ force: 300 })).ms).toBeLessThan(2_000);
    });
  });

  it('dopo un annullamento non lascia vivi gli hook che ignorano SIGTERM', async () => {
    Object.assign(stopTimes, { ask: 500, insist: 300 });
    const pidFile = join(repo.path, '..', 'ostinato.pid');
    const hook = join(repo.path, '.git/hooks/pre-commit');
    mkdirSync(join(repo.path, '.git/hooks'), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\ntrap '' TERM\nsleep 30 >/dev/null 2>&1 &\necho $! > '${pidFile}'\necho avviso >&2\nwait\n`);
    chmodSync(hook, 0o755);
    repo.write('f', '1'); repo.git('add', 'f');
    const controller = new AbortController();
    const result = git(repo.path, ['commit', '-m', 'x'], { mode: 'write', signal: controller.signal }).catch((e) => e);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(50);
    await sleep(100);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    controller.abort();
    const errore = await result;
    expect(errore.code).toBe('cancelled');
    expect(errore.stderr).toContain('avviso');
    await sleep(200);
    expect(alive(pid)).toBe(false);
  });

  it('riconosce index.lock anche con un apostrofo nel percorso', async () => {
    const dir = join(repo.path, '..', "l'apostrofo");
    mkdirSync(dir);
    await git(dir, ['init']);
    writeFileSync(join(dir, 'f'), '1'); writeFileSync(join(dir, '.git/index.lock'), '');
    await expect(git(dir, ['add', 'f'], { mode: 'write' })).rejects.toMatchObject({ code: 'locked' });
  });

  it('non scambia un .git in sola lettura per un lock o per un errore di autenticazione', async () => {
    repo.write('f', '1');
    chmodSync(join(repo.path, '.git'), 0o555);
    try {
      const errore = await git(repo.path, ['add', 'f'], { mode: 'write' }).catch((e) => e);
      expect(errore).toBeInstanceOf(GitError);
      expect(errore.code).toBe('failed');
    } finally {
      chmodSync(join(repo.path, '.git'), 0o755);
    }
  });

  it('un errore in onOutput non diventa un errore non gestito', async () => {
    const testo = await git(repo.path, ['rev-parse', 'HEAD'], { onOutput: () => { throw new Error('boom'); } });
    expect(testo.length).toBe(41);
    await sleep(50);
  });

  it('rispetta il tempo massimo', async () => {
    const inizio = Date.now();
    await expect(git(repo.path, ['-c', 'alias.s=!sleep 5', 's'], { timeoutMs: 200 })).rejects.toMatchObject({ code: 'failed' });
    expect(Date.now() - inizio).toBeLessThan(2000);
  });

  it('il registro di git non contiene password, anche se l\'utente ha tolto la protezione', async () => {
    process.env.GIT_TRACE2_REDACT = '0';
    const trace = join(repo.path, 'registro');
    await git(repo.path, ['ls-remote', 'https://utente:SEGRETO@127.0.0.1:1/x.git'], { trace }).catch(() => {});
    const text = readFileSync(trace, 'utf8');
    expect(text).toContain('127.0.0.1:1/x.git');
    expect(text).not.toContain('SEGRETO');
  });

  it.skipIf(process.platform === 'win32')('senza nessuno davanti non chiede credenziali, e lo dice anche agli strumenti dell\'utente', async () => {
    const script = (name: string, body: string) => {
      const path = join(repo.path, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const asked = join(repo.path, 'chiesto');
    const seen = join(repo.path, 'interattivo');
    repo.git('config', 'core.askPass', script('chiedi', `echo x >> '${asked}'; echo x`));
    repo.git('config', 'credential.helper', script('deposito', `git config credential.interactive > '${seen}'`));
    const fill = (unattended: boolean) => git(repo.path, ['credential', 'fill'], { unattended, input: 'protocol=https\nhost=esempio.invalid\n\n' });
    await expect(fill(true)).rejects.toBeInstanceOf(GitError);
    expect(existsSync(asked)).toBe(false);
    expect(readFileSync(seen, 'utf8').trim()).toBe('false');
    expect(await fill(false)).toContain('password=x');
    expect(existsSync(asked)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('senza nessuno davanti non usa gpg-agent come agente SSH, che chiederebbe la passphrase', async () => {
    const socket = (unattended: boolean) => git(repo.path, ['-c', 'alias.e=!echo "$SSH_AUTH_SOCK"', 'e'], { unattended });
    for (const [value, kept] of [['/x/S.gpg-agent.ssh', ''], ['/x/agent.1', '/x/agent.1']] as const) {
      process.env.SSH_AUTH_SOCK = value;
      expect(await socket(true)).toBe(`${kept}\n`);
      expect(await socket(false)).toBe(`${value}\n`);
    }
  });

  it('passa input allo standard input', async () => {
    const atteso = createHash('sha1').update('blob 5\0ciao\n').digest('hex');
    expect((await git(repo.path, ['hash-object', '--stdin'], { input: 'ciao\n' })).trim()).toBe(atteso);
  });

  it('decodifica i caratteri multibyte divisi tra più blocchi', async () => {
    const testo = await git(repo.path, ['-c', 'alias.u=!printf "\\303"; sleep 0.3; printf "\\250"', 'u']);
    expect(testo).toBe('è');
  });
});
