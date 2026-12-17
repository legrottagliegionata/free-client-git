import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { systemFolderChooser } from './desktop';
import { git, GitError } from './git/run';
import { startServer, type RunningServer } from './http/server';
import { askRunning, forgetInstance, lastPort, LaunchError, newSecret, saveInstance, withStartLock, type Instance } from './instance';
import { createLifetime, TIMES, type Lifetime } from './lifetime';
import { configDir } from './workspace/config';

const FIRST_PORT = 4810;
const PORTS = 20;
const GIT_MS = 10_000;
const SHELL_MS = 5_000;
const MAX_LOG = 512 * 1024;
const IS_WINDOWS = process.platform === 'win32';

/** Variabili che descrivono la shell interrogata, non l'ambiente dell'utente. */
const SHELL_ONLY = ['_', 'SHLVL', 'PWD', 'OLDPWD'];

/**
 * L'ambiente che l'utente ha nel terminale: un programma aperto da un'icona non riceve PATH, SSH_AUTH_SOCK e il resto di ciò
 * che serve a hook, firma e credenziali. Dove la shell non dice nulla, o non risponde in tempo, vale quello del processo.
 */
export async function shellEnvironment(shell = process.env.SHELL || userInfo().shell): Promise<NodeJS.ProcessEnv> {
  if (IS_WINDOWS || !shell) return { ...process.env };
  const mark = `gitworkspaces-${randomUUID()}`;
  // Interattiva e di login: nvm e simili si configurano in file che le altre shell non leggono. Il profilo può stampare altro, da qui i segni.
  const command = `'${process.execPath.replaceAll("'", "'\\''")}' -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`;
  const found = await new Promise<Record<string, string>>((ok) => {
    const child = spawn(shell, ['-ilc', command], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    const finish = (value: Record<string, string>) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
      ok(value);
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* già finita */ }
      finish({});
    }, SHELL_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      text += chunk;
      const [, json, rest] = text.split(mark);
      if (rest === undefined) return;
      // Senza aspettare l'uscita: il profilo può aver lasciato in esecuzione altri programmi.
      try { finish(JSON.parse(json!) as Record<string, string>); } catch { finish({}); }
    });
    child.on('error', () => finish({}));
    child.on('close', () => finish({}));
  });
  // La cartella della configurazione non cambia ad avvio iniziato: il secondo avvio non troverebbe più il server.
  for (const name of Object.keys(found)) if (SHELL_ONLY.includes(name) || name.startsWith('GITWORKSPACES_')) delete found[name];
  return { ...process.env, ...found };
}

async function checkGit(): Promise<void> {
  const advice = 'GitWorkspaces richiede git 2.35 o successivo: installalo da https://git-scm.com e riprova.';
  let text: string;
  try { text = await git(homedir(), ['--version'], { timeoutMs: GIT_MS }); } catch (error) {
    if (error instanceof GitError) throw new LaunchError(`git non si trova o non si avvia. ${advice}`);
    throw error;
  }
  const [, major, minor] = /(\d+)\.(\d+)/.exec(text) ?? [];
  if (Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 35)) return;
  throw new LaunchError(`La versione di git installata è troppo vecchia (${text.trim().replace(/^git version /, '')}). ${advice}`);
}

async function listen(port: number | undefined, start: (port: number) => Promise<RunningServer>): Promise<RunningServer> {
  // La stessa porta dell'ultima volta, se è libera: una finestra rimasta aperta si ricollega.
  const usual = Array.from({ length: PORTS }, (_, n) => FIRST_PORT + n);
  const ports = port === undefined ? new Set([await lastPort() ?? FIRST_PORT, ...usual]) : [port];
  for (const candidate of ports) {
    try { return await start(candidate); } catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new LaunchError(port === undefined
    ? `Le porte da ${FIRST_PORT} a ${FIRST_PORT + PORTS - 1} sono tutte occupate: indicane un'altra con --port.`
    : `La porta ${port} è occupata o riservata al sistema: indicane un'altra con --port.`);
}

export interface LaunchOptions {
  /** Cartella da cui creare i workspace, percorso completo. */
  folder?: string;
  port?: number;
  /** Avviato dall'icona: l'ambiente si chiede alla shell e il server si spegne da solo. */
  icon: boolean;
  webDir: string;
  times?: typeof TIMES;
}

export interface Launched {
  port: number;
  /** Codice monouso per la finestra. */
  code: string;
  /** Solo se il server è nato qui; altrimenti era già attivo in un altro processo. */
  server?: { close(): Promise<void>; closed: Promise<void> };
}

/** Trova il server attivo o ne avvia uno: in ogni istante ce n'è al massimo uno per utente. */
export function launch(o: LaunchOptions): Promise<Launched> {
  return withStartLock(async () => {
    const running = await askRunning({ action: 'open', folder: o.folder });
    if (running) return running;
    if (o.icon) Object.assign(process.env, await shellEnvironment());
    await checkGit();

    const secret = newSecret();
    let lifetime: Lifetime | undefined;
    const server = await listen(o.port, (port) => startServer({
      port, webDir: o.webDir, secret, chooser: systemFolderChooser(), opened: () => lifetime?.opened(),
    }));
    const instance: Instance = { port: server.port, pid: process.pid, secret };
    try { await saveInstance(instance); } catch (error) { await server.close(); throw error; }

    let finished = () => {};
    const closed = new Promise<void>((ok) => { finished = ok; });
    let closing = false;
    const close = async () => {
      if (closing) return closed;
      closing = true;
      lifetime?.close();
      try {
        await server.close();
        await forgetInstance(instance).catch(() => {}); // resta un file vecchio, che il prossimo avvio riconosce
      } finally { finished(); }
    };
    if (o.icon) lifetime = createLifetime({ windows: server.windows, jobs: server.jobs, stop: () => void close() }, o.times);
    return { port: server.port, code: server.newCode(o.folder), server: { close, closed } };
  });
}

const logFile = () => join(configDir(), 'server.log');

/** Una riga nel registro: di un server avviato dall'icona lo standard error finisce lì. Mai indirizzi con codici, token o valori dell'ambiente. */
export function log(text: string): void {
  process.stderr.write(`${new Date().toISOString()} ${text}\n`);
}

/** Tiene solo l'ultima parte del registro quando supera il limite. Chi scrive in coda continua dal nuovo fondo. */
export function trimLog(): void {
  try {
    if (statSync(logFile()).size <= MAX_LOG) return;
    const tail = readFileSync(logFile()).subarray(-MAX_LOG / 2);
    writeFileSync(logFile(), tail.subarray(tail.indexOf('\n') + 1));
  } catch { /* non c'è ancora */ }
}

/** Riavvia questo programma in un processo a sé, che resta attivo quando l'avviatore dell'icona finisce. */
export async function startDetached(script: string, args: string[]): Promise<void> {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  trimLog();
  const output = openSync(logFile(), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: ['ignore', output, output], cwd: homedir() });
    await new Promise<void>((ok, ko) => { child.on('spawn', ok); child.on('error', ko); });
    child.unref();
  } finally { closeSync(output); }
}
