import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
rmSync(join(root, 'dist'), { recursive: true, force: true });

await build({
  absWorkingDir: root,
  entryPoints: { server: 'server/http/server.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
});

// L'interfaccia finisce in dist/web: è la cartella da passare a startServer come webDir.
const ng = join(root, 'node_modules', '@angular', 'cli', 'bin', 'ng.js');
execFileSync(process.execPath, [ng, 'build'], { cwd: root, stdio: 'inherit' });
