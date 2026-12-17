import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type { ErrorCode } from '../../shared/api';

export interface GitOptions {
  mode?: 'read' | 'write';
  input?: string;
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
  timeoutMs?: number;
  /** Restituisce i byte esatti dell'output, senza decodifica. */
  raw?: boolean;
  /** Solo con raw, e solo in lettura: raggiunti questi byte git si ferma e si restituisce ciò che ha scritto fin lì. */
  maxBytes?: number;
  /** Configurazione valida solo per questo comando. Non si usa -c, che non accetta "=" nei nomi di branch e remoti. */
  config?: [key: string, value: string][];
  /** File in cui git registra ciò che fa (GIT_TRACE2_EVENT), separato da ciò che scrivono gli hook. */
  trace?: string;
  /** Parla con un remoto, quindi può restare fermo: occupa solo i posti riservati alla rete. */
  network?: boolean;
  /** Può durare molto: un commit con i suoi hook, uno strumento di merge aperto. */
  long?: boolean;
  /** Tempo massimo senza alcun output. */
  silentMs?: number;
  /** Nessuna richiesta di credenziali o passphrase, nemmeno in una finestra: se mancano, il comando fallisce. */
  unattended?: boolean;
}

export class GitError extends Error {
  /** Non si sa se sul remoto è cambiato qualcosa: l'utente deve controllare. */
  uncertain = false;
  /** I file di cui parla l'errore. */
  files?: string[];
  constructor(public code: ErrorCode, message: string, public stderr = '', public stdout = '') {
    super(message);
    this.name = 'GitError';
  }
}

/** Il comando non ha scritto nulla per il tempo concesso (silentMs). */
export class SilentError extends GitError {}

const MAX_PROCESSES = 8;
/** Comandi che possono durare minuti, per un hook o perché aspettano l'utente: hanno posti loro, così non li tolgono agli altri. */
const MAX_LONG = 8;
/** Operazioni di rete insieme, in tutto il server. */
export const MAX_NETWORK = 4;
const READ_TIMEOUT_MS = 30_000;
// Dopo l'uscita di git, tempo concesso all'output rimasto nei tubi prima di chiuderli: gli hook possono lasciare processi in background.
const OUTPUT_GRACE_MS = 500;
const KILL_GRACE_MS = 3_000;
const IS_WINDOWS = process.platform === 'win32';

export const STRIPPED_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_NAMESPACE', 'GIT_PREFIX', 'GPG_TTY', 'LC_ALL',
];

export function cancelled(): GitError {
  return new GitError('cancelled', 'Operazione annullata');
}

/** Limite di lavori contemporanei. La funzione restituita dà un posto, nell'ordine d'arrivo: si libera chiamando il risultato. */
function createLimit(max: number): (signal?: AbortSignal) => Promise<() => void> {
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next(); // il posto passa direttamente al successivo
    else running--;
  };
  return async (signal) => {
    if (signal?.aborted) throw cancelled();
    if (running < max) { running++; return release; }
    // Una chiamata in coda annullata esce subito, senza aspettare.
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiting.splice(waiting.indexOf(grant), 1);
        reject(cancelled());
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(release);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      waiting.push(grant);
    });
  };
}

const acquire = createLimit(MAX_PROCESSES);
const acquireLong = createLimit(MAX_LONG);
// Preso prima del posto generale: i comandi di rete, che possono restare fermi, non occupano mai più di metà dei posti.
const acquireNetwork = createLimit(MAX_NETWORK);

function buildEnv(mode: 'read' | 'write', opts: GitOptions): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of STRIPPED_ENV) delete env[name];
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_EDITOR = 'true';
  env.LC_MESSAGES = 'C';
  if (mode === 'read') {
    env.GIT_OPTIONAL_LOCKS = '0';
    // In scrittura gli hook di commit (lint-staged e simili) devono ricevere i percorsi come li intendono loro.
    env.GIT_LITERAL_PATHSPECS = '1';
  }
  const config = [...opts.config ?? []];
  if (opts.unattended) {
    // Vuoto, non assente: così git non passa a core.askPass né a SSH_ASKPASS.
    env.GIT_ASKPASS = '';
    env.SSH_ASKPASS = '';
    env.SSH_ASKPASS_REQUIRE = 'never';
    env.GCM_INTERACTIVE = 'never';
    config.push(['credential.interactive', 'false']);
    // gpg-agent usato come agente SSH chiede la passphrase in una propria finestra.
    if (env.SSH_AUTH_SOCK?.includes('gpg-agent')) delete env.SSH_AUTH_SOCK;
  }
  if (config.length) {
    let count = Number(env.GIT_CONFIG_COUNT) || 0;
    for (const [key, value] of config) {
      env[`GIT_CONFIG_KEY_${count}`] = key;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count++;
    }
    env.GIT_CONFIG_COUNT = String(count);
  }
  if (opts.trace !== undefined) {
    env.GIT_TRACE2_EVENT = opts.trace;
    env.GIT_TRACE2_REDACT = '1'; // il registro contiene gli indirizzi dei remoti: mai con la password
  }
  return env;
}

/** Il messaggio di git quando un file di blocco esiste già; il gruppo è il percorso del blocco. */
export const LOCK_MESSAGE = /Unable to create '(.*\.lock)': File exists/;

function classify(stderr: string): ErrorCode {
  if (LOCK_MESSAGE.test(stderr)) return 'locked';
  if (/Permission denied \(|Authentication failed|could not read Username|gpg failed to sign/i.test(stderr)) return 'auth';
  return 'failed';
}

/** Un segnale a git e a tutto ciò che ha avviato. */
function signalTree(pid: number, signal: 'SIGINT' | 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (IS_WINDOWS) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
    else process.kill(-pid, signal);
  } catch { /* il gruppo è già terminato */ }
}
function treeAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { return false; }
}

/**
 * Un'interruzione comincia come un Ctrl+C nel terminale: git esce subito, ma gli hook che hanno messo da parte le modifiche non in stage
 * hanno il tempo di rimetterle (ask); poi SIGTERM, e dopo altro tempo (insist) si chiude di forza. In millisecondi.
 */
export const stopTimes = { ask: 10_000, insist: 2_000 };
const STOP_CHECK_MS = 50;
/** Come chiudere di forza i comandi che si stanno interrompendo con un segnale. */
const stopping = new Map<AbortSignal, Set<() => void>>();
/** Non aspetta più gli hook dei comandi già interrotti con questo segnale. */
export function stopNow(signal: AbortSignal): void { for (const kill of stopping.get(signal) ?? []) kill(); }

const alive = new Set<number>();
// Git sta in un gruppo di processi a parte, che non finisce con il server. Se il server cade o esce senza aspettare, un piccolo processo
// a sé dà a tutti gli stessi tempi: agli hook per rimettere a posto, a git per togliere i suoi file di blocco. Qui non si può più
// aspettare. Solo un server chiuso di forza non può farlo. Un gruppo finito esce dall'elenco: il suo numero può passare a un altro programma.
const REAPER = `let [ask, insist, ...pids] = process.argv.slice(1).map(Number); const start = Date.now(); let step = 0;
const send = (s) => { for (const p of pids) try { process.kill(-p, s); } catch {} };
setInterval(() => { const ms = Date.now() - start; pids = pids.filter((p) => { try { process.kill(-p, 0); return true; } catch { return false; } });
  if (!pids.length || ms > ask + insist + 2000) process.exit(); if (step === 0 && ms > ask) { step = 1; send('SIGTERM'); } if (ms > ask + insist) send('SIGKILL'); }, 100);`;
process.on('exit', () => {
  for (const pid of alive) signalTree(pid, 'SIGINT');
  if (!alive.size || IS_WINDOWS) return;
  try { spawn(process.execPath, ['-e', REAPER, ...[stopTimes.ask, stopTimes.insist, ...alive].map(String)], { detached: true, stdio: 'ignore', cwd: tmpdir() }).unref(); } catch { for (const pid of alive) signalTree(pid, 'SIGKILL'); }
});

export function git(cwd: string, args: string[], opts: GitOptions & { raw: true }): Promise<Buffer>;
export function git(cwd: string, args: string[], opts?: GitOptions): Promise<string>;
export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<string | Buffer> {
  const mode = opts.mode ?? 'read';
  const timeoutMs = opts.timeoutMs ?? (mode === 'read' ? READ_TIMEOUT_MS : undefined);
  const fullArgs = mode === 'read' ? ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', ...args] : args;

  const releaseNetwork = opts.network ? await acquireNetwork(opts.signal) : null;
  let release: (() => void) | null = null;
  try {
    release = await (opts.long ? acquireLong : acquire)(opts.signal);
    if (opts.signal?.aborted) throw cancelled();
    return await new Promise<string | Buffer>((resolve, reject) => {
      // Su macOS e Linux il gruppo di processi dedicato toglie il terminale a SSH e permette di chiudere anche gli hook.
      const child = spawn('git', fullArgs, {
        cwd,
        env: buildEnv(mode, opts),
        detached: !IS_WINDOWS,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const pid = child.pid;
      // Un'operazione che nessuno ha chiesto, come il fetch automatico, non ha modifiche dell'utente da rimettere: non fa aspettare chi viene dopo.
      const hooks = mode === 'write' && !opts.unattended;
      if (pid !== undefined) alive.add(pid);
      const out = new StringDecoder('utf8');
      const err = new StringDecoder('utf8');
      let stdout = '';
      const chunks: Buffer[] = [];
      let received = 0;
      const enough = () => opts.maxBytes !== undefined && received >= opts.maxBytes;
      let stderr = '';
      let interrupted: GitError | null = null;
      let exited: { code: number | null } | null = null;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let silence: NodeJS.Timeout | undefined;
      let escalation: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      /** Interrotto, si aspetta che finisca tutto il gruppo. */
      let waiting: NodeJS.Timeout | undefined;
      const kill = () => signalTree(pid!, 'SIGKILL');

      const emit = (text: string) => {
        if (!text) return;
        try { opts.onOutput?.(text); } catch { /* un ascoltatore difettoso non deve far cadere il server */ }
      };
      const onAbort = () => interrupt(cancelled());
      const settle = () => {
        if (settled) return;
        settled = true;
        if (pid !== undefined) alive.delete(pid);
        clearTimeout(timer);
        clearTimeout(silence);
        clearTimeout(escalation);
        clearTimeout(grace);
        clearInterval(waiting);
        if (opts.signal) { const kills = stopping.get(opts.signal); kills?.delete(kill); if (!kills?.size) stopping.delete(opts.signal); }
        opts.signal?.removeEventListener('abort', onAbort);
        child.stdout!.destroy();
        child.stderr!.destroy();
        stdout += out.end();
        stderr += err.end();
        if (interrupted && exited?.code !== 0) {
          interrupted.stderr = stderr;
          interrupted.stdout = stdout;
          return reject(interrupted);
        }
        if (exited?.code === 0 || (enough() && !interrupted)) return resolve(opts.raw ? Buffer.concat(chunks) : stdout);
        const message = stderr.trim() || `git ${args[0] ?? ''} non è riuscito (codice ${exited?.code ?? 'sconosciuto'})`;
        reject(new GitError(classify(stderr), message, stderr, stdout));
      };
      const interrupt = (error: GitError) => {
        if (interrupted || exited || pid === undefined) return;
        interrupted = error;
        if (!hooks || IS_WINDOWS) {
          signalTree(pid, 'SIGTERM');
          escalation = setTimeout(kill, KILL_GRACE_MS);
          return;
        }
        if (opts.signal) stopping.set(opts.signal, (stopping.get(opts.signal) ?? new Set()).add(kill));
        signalTree(pid, 'SIGINT');
        const asked = performance.now();
        let insisted = false;
        waiting = setInterval(() => {
          if (!treeAlive(pid)) { if (exited) settle(); return; }
          const ms = performance.now() - asked;
          if (ms > stopTimes.ask && !insisted) { insisted = true; signalTree(pid, 'SIGTERM'); }
          if (ms > stopTimes.ask + stopTimes.insist) kill();
          // Un processo che nemmeno così finisce (un disco di rete fermo) non deve tenere occupato il repository per sempre.
          if (exited && ms > stopTimes.ask + stopTimes.insist + KILL_GRACE_MS) settle();
        }, STOP_CHECK_MS);
      };

      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => interrupt(new GitError('failed', 'git ha superato il tempo massimo')), timeoutMs);
      }

      const listen = () => {
        clearTimeout(silence);
        if (opts.silentMs === undefined || settled) return;
        silence = setTimeout(() => interrupt(new SilentError('failed', 'git non ha scritto nulla per troppo tempo')), opts.silentMs);
      };
      listen();

      child.stdout!.on('data', (chunk: Buffer) => {
        listen();
        if (enough()) return;
        if (opts.raw) {
          chunks.push(chunk);
          received += chunk.length;
          if (enough() && pid !== undefined) kill();
        }
        const text = out.write(chunk);
        stdout += text;
        emit(text);
      });
      child.stderr!.on('data', (chunk: Buffer) => { listen(); const text = err.write(chunk); stderr += text; emit(text); });
      child.on('error', (error) => {
        if (exited) return;
        exited = { code: null };
        stderr = `Impossibile avviare git: ${error.message}`;
        settle();
      });
      child.on('exit', (code) => {
        exited = { code };
        if (waiting) return;
        // Di una lettura interrotta non resta nulla da aspettare.
        if (interrupted) kill();
        grace = setTimeout(settle, OUTPUT_GRACE_MS);
      });
      child.on('close', () => { if (!waiting) settle(); });

      if (opts.input !== undefined) {
        child.stdin!.on('error', () => {}); // git può chiudere l'input prima di leggerlo tutto
        child.stdin!.end(opts.input);
      }
    });
  } finally {
    release?.();
    releaseNetwork?.();
  }
}
