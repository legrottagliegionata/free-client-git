import { build } from 'esbuild';
import { existsSync } from 'node:fs';

const entry = ['server/cli.ts', 'server/git/run.ts'].find((file) => existsSync(file));

await build({
  entryPoints: [entry],
  outdir: 'dist',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
});
