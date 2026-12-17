import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
rmSync(join(root, 'dist'), { recursive: true, force: true });

await build({
  absWorkingDir: root,
  // cli è il programma; server serve a scripts/demo.mjs e non entra nel pacchetto.
  entryPoints: { cli: 'server/cli.ts', server: 'server/http/server.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Due build della stessa versione sono diverse: un server attivo si sostituisce quando cambia il programma su disco.
  define: { BUILD_ID: JSON.stringify(`${version}+${randomBytes(6).toString('hex')}`) },
});

chmodSync(join(root, 'dist', 'cli.js'), 0o755);

// L'interfaccia finisce in dist/web: è la cartella da passare a startServer come webDir.
const ng = join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
execFileSync(process.execPath, [ng, 'build'], { cwd: root, stdio: 'inherit' });
