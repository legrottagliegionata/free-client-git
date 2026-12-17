// Rigenera assets/icon.icns da assets/icon.svg: node scripts/icon.mjs
// Solo su macOS, con i programmi del sistema (sips e iconutil). Va rifatto solo quando cambia il disegno.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const assets = join(dirname(dirname(fileURLToPath(import.meta.url))), 'assets');
const work = mkdtempSync(join(tmpdir(), 'gitworkspaces-icona-'));
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });
try {
  const full = join(work, 'icona.png');
  run('sips', '-s', 'format', 'png', join(assets, 'icon.svg'), '--out', full);
  const set = join(work, 'icona.iconset');
  mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    run('sips', '-z', size, size, full, '--out', join(set, `icon_${size}x${size}.png`));
    run('sips', '-z', size * 2, size * 2, full, '--out', join(set, `icon_${size}x${size}@2x.png`));
  }
  run('iconutil', '-c', 'icns', set, '-o', join(assets, 'icon.icns'));
} finally { rmSync(work, { recursive: true, force: true }); }
