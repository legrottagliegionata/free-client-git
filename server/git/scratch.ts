import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkOpen, configDir } from '../workspace/config';

const folder = () => join(configDir(), 'letture');
const quoted = (path: string) => `"${path.replace(/["\\]/g, '\\$&')}"`;

/**
 * Per i comandi di lettura che mentre lavorano creano oggetti, come il confronto di un merge con quello che rifarebbe git: nel
 * repository dell'utente una lettura non scrive mai, neanche per un istante. Dà le opzioni con cui git usa una cartella sua al posto
 * di .git: gli oggetti nuovi vanno lì, quelli del repository si leggono e basta. File, attributi e configurazione restano i suoi.
 */
export async function withScratch<T>(path: string, commonDir: string, sha: string, work: (options: string[]) => Promise<T>): Promise<T> {
  checkOpen();
  const dir = join(folder(), `${process.pid}-${randomUUID()}`);
  try {
    for (const name of ['objects/info', 'refs', 'info']) await mkdir(join(dir, name), { recursive: true });
    await Promise.all([
      writeFile(join(dir, 'HEAD'), 'ref: refs/heads/nessuno\n'),
      writeFile(join(dir, 'objects', 'info', 'alternates'), `${join(commonDir, 'objects')}\n`),
      // Il formato git lo cerca solo qui, non nei file inclusi.
      writeFile(join(dir, 'config'), `[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectFormat = ${sha.length === 64 ? 'sha256' : 'sha1'}\n[include]\n\tpath = ${quoted(join(commonDir, 'config'))}\n`),
      // Se mancano non servono: il primo c'è solo nei cloni superficiali.
      ...['shallow', 'info/attributes'].map((name) => copyFile(join(commonDir, name), join(dir, name)).catch(() => {})),
    ]);
    return await work([`--git-dir=${dir}`, `--work-tree=${path}`]);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Toglie ciò che ha lasciato un server chiuso di forza. */
export async function removeLeftovers(): Promise<void> {
  const names = await readdir(folder()).catch(() => []);
  await Promise.all(names.filter((name) => !running(Number.parseInt(name, 10))).map((name) => rm(join(folder(), name), { recursive: true, force: true }).catch(() => {})));
}
