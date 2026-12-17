import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LAST_MS = 15_000; // alcuni hook di prova lasciano di proposito un processo per qualche secondo

/** Processi che lavorano dentro una cartella, anche se intanto è stata cancellata: un hook ha un comando relativo, si riconosce da qui. */
function workingIn(folder: string): { pid: number; folder: string }[] {
  const found: { pid: number; folder: string }[] = [];
  if (process.platform === 'linux') {
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try { found.push({ pid: Number(pid), folder: readlinkSync(`/proc/${pid}/cwd`) }); } catch { /* finito, o di un altro utente */ }
    }
  } else if (process.platform === 'darwin') {
    let pid = 0;
    const out = execFileSync('lsof', ['-w', '-a', '-d', 'cwd', '-u', String(process.getuid!()), '-Fpn'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n')) found.push({ pid, folder: line.slice(1) });
    }
  }
  return found.filter((p) => p.folder === folder || p.folder.startsWith(`${folder}/`));
}

/** Tutti i test lavorano in una cartella temporanea di questo giro: alla fine nessun processo deve essere rimasto lì. */
export default function setup(): () => Promise<void> {
  const before = process.env.TMPDIR;
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'gitworkspaces-giro-')));
  process.env.TMPDIR = folder;
  return async () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    const end = Date.now() + LAST_MS;
    let left = workingIn(folder);
    while (left.length && Date.now() < end) {
      await new Promise((ok) => setTimeout(ok, 200));
      left = workingIn(folder);
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    if (!left.length) return;
    console.error(`I test hanno lasciato ${left.length} processi:\n${left.map((p) => `${p.pid} in ${p.folder}`).join('\n')}`);
    for (const { pid } of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* già finito */ } }
    process.exitCode = 1;
  };
}
