import { spawn } from 'node:child_process';
import { join } from 'node:path';

// Programmi del sistema che si vedono sullo schermo: browser, avvisi, scelta di una cartella.

/** Avvia un programma e dice se ha funzionato. wait: si aspetta la fine, altrimenti basta che parta. */
type Run = (command: string, args: string[], wait: boolean) => Promise<boolean>;

// Nessun dettaglio degli errori: la riga di comando contiene il codice monouso.
const runProgram: Run = (command, args, wait) => new Promise((ok) => {
  const child = spawn(command, args, { stdio: 'ignore', detached: !wait, windowsHide: true });
  child.on('error', () => ok(false));
  if (wait) child.on('exit', (code) => ok(code === 0));
  else child.on('spawn', () => { child.unref(); ok(true); });
});

export type WindowKind = 'edge' | 'chrome' | 'browser';
interface Candidate { kind: WindowKind; command: string; args: string[]; wait: boolean }

function candidates(url: string, platform: NodeJS.Platform): Candidate[] {
  // Un comando scelto dall'utente vale al posto di tutti gli altri; lo usano anche i test, che non devono aprire finestre vere.
  const chosen = process.env.GITWORKSPACES_BROWSER;
  if (chosen) return [{ kind: 'browser', command: chosen, args: [url], wait: false }];
  const app = `--app=${url}`;
  if (platform === 'darwin') {
    // -n: senza, gli argomenti vanno persi se il browser è già aperto. Il nuovo processo li passa a quello in corso e finisce.
    const own = (kind: WindowKind, name: string): Candidate => ({ kind, command: 'open', args: ['-na', name, '--args', app], wait: true });
    return [own('edge', 'Microsoft Edge'), own('chrome', 'Google Chrome'), { kind: 'browser', command: 'open', args: [url], wait: true }];
  }
  const own = (kind: WindowKind, command: string): Candidate => ({ kind, command, args: [app], wait: false });
  if (platform === 'win32') {
    const folders = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter((f) => f !== undefined);
    return [
      ...folders.map((f) => own('edge', join(f, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))),
      ...folders.map((f) => own('chrome', join(f, 'Google', 'Chrome', 'Application', 'chrome.exe'))),
      { kind: 'browser', command: 'rundll32', args: ['url.dll,FileProtocolHandler', url], wait: false },
    ];
  }
  return [
    own('edge', 'microsoft-edge'), own('chrome', 'google-chrome'), own('chrome', 'chromium'),
    { kind: 'browser', command: 'xdg-open', args: [url], wait: false },
  ];
}

/** Apre l'indirizzo in una finestra propria, senza barra degli indirizzi, con Edge o Chrome; altrimenti nel browser predefinito. */
export async function openWindow(url: string, { platform = process.platform, run = runProgram }: { platform?: NodeJS.Platform; run?: Run } = {}): Promise<WindowKind> {
  for (const { kind, command, args, wait } of candidates(url, platform)) if (await run(command, args, wait)) return kind;
  throw new Error('Non è stato possibile aprire la finestra: nessun browser ha risposto.');
}

/** Mostra un avviso a chi ha avviato dall'icona e non ha un terminale. I testi sono argomenti: dentro lo script potrebbero diventare codice. */
export function showAlert(kind: 'critical' | 'informational', title: string, text: string): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false);
  return runProgram('osascript', ['-e', 'on run argv', '-e', `display alert (item 1 of argv) message (item 2 of argv) as ${kind}`, '-e', 'end run', '--', title, text], false);
}

export interface FolderChooser {
  /** Il percorso scelto, oppure null se l'utente annulla. */
  choose(): Promise<string | null>;
  close(): void;
}

const CHOOSE = [
  'on run argv',
  'activate',
  'try',
  'return POSIX path of (choose folder with prompt (item 1 of argv))',
  'on error number -128', // annullato
  'return ""',
  'end try',
  'end run',
];

/** La finestra di sistema per scegliere una cartella, dove esiste. */
export function systemFolderChooser(platform: NodeJS.Platform = process.platform): FolderChooser | undefined {
  if (platform !== 'darwin') return undefined;
  const open = new Set<() => void>();
  return {
    choose: () => new Promise((ok, ko) => {
      const child = spawn('osascript', [...CHOOSE.flatMap((line) => ['-e', line]), '--', 'Scegli la cartella'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const kill = () => child.kill();
      open.add(kill);
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('error', ko);
      child.on('close', (code) => {
        open.delete(kill);
        if (code !== 0) { ko(new Error('osascript non è riuscito')); return; }
        const path = Buffer.concat(chunks).toString('utf8').replace(/\n$/, '');
        ok(path === '' ? null : path.replace(/(.)\/$/, '$1'));
      });
    }),
    close() { for (const kill of open) kill(); },
  };
}
