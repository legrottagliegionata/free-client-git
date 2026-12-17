import { execFileSync } from 'node:child_process';
import { chmodSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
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
});

chmodSync(join(root, 'dist', 'cli.js'), 0o755);

// L'interfaccia finisce in dist/web: è la cartella da passare a startServer come webDir.
const ng = join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
execFileSync(process.execPath, [ng, 'build'], { cwd: root, stdio: 'inherit' });
