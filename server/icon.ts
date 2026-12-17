import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LaunchError } from './instance';

const NAME = 'GitWorkspaces.app';
/** Voce dell'Info.plist che distingue un'app creata qui da un'altra con lo stesso nome. */
const MARK = '<key>GitWorkspacesIcon</key>';

const appsDir = () => process.env.GITWORKSPACES_APPS || join(homedir(), 'Applications');

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  ${MARK}<true/>
  <key>CFBundleIdentifier</key><string>local.gitworkspaces.icon</string>
  <key>CFBundleName</key><string>GitWorkspaces</string>
  <key>CFBundleDevelopmentRegion</key><string>it</string>
  <key>CFBundleExecutable</key><string>GitWorkspaces</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <!-- Finisce subito: nel Dock resta solo la finestra del browser. -->
  <key>LSUIElement</key><true/>
  <!-- Senza, per un programma che è uno script macOS può chiedere di installare Rosetta. -->
  <key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array>
${['DesktopFolder', 'DocumentsFolder', 'DownloadsFolder', 'RemovableVolumes', 'NetworkVolumes'].map((place) => `  <key>NS${place}UsageDescription</key><string>GitWorkspaces legge i repository che si trovano qui.</string>`).join('\n')}
</dict>
</plist>
`;

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

const launcher = (node: string, cli: string) => `#!/bin/sh
# Creato da "gitworkspaces icon": ripeti il comando per aggiornarlo.
NODE=${quote(node)}
CLI=${quote(cli)}

show_error() {
  osascript -e 'on run argv' -e 'display alert "GitWorkspaces non si avvia" message (item 1 of argv) as critical' -e 'end run' -- "$1" >/dev/null 2>&1
  exit 1
}

[ -f "$CLI" ] || show_error "Il programma non è più in $CLI. Se lo hai spostato o reinstallato, esegui di nuovo nel terminale: gitworkspaces icon"

# Aggiornando node la sua posizione può cambiare: si chiede alla shell dell'utente, che però può non rispondere.
if [ ! -x "$NODE" ]; then
  NODE=$(
    {
      set -m # ogni comando nel proprio gruppo, per poterlo chiudere insieme a ciò che ha avviato
      "\${SHELL:-/bin/zsh}" -ilc 'node -p "String.fromCharCode(10) + process.version + process.execPath"' &
      shell=$!
      ( sleep 10; kill -9 -- "-$shell" ) >/dev/null &
      limit=$!
      wait "$shell"
      kill -- "-$limit"
    } 2>/dev/null </dev/null | sed -n 's/^v[0-9.]*\\//\\//p' | tail -n 1
  )
  [ -x "$NODE" ] || show_error "Non trovo node: installalo da https://nodejs.org e riprova."
fi

error=$("$NODE" "$CLI" --from-icon 2>&1 >/dev/null) || show_error "$error"
`;

async function ours(app: string): Promise<'assente' | 'nostra' | 'altra'> {
  const found = await lstat(app).catch(() => null);
  if (!found) return 'assente';
  // Un collegamento porta a una cartella di altri.
  if (!found.isDirectory()) return 'altra';
  const plist = await readFile(join(app, 'Contents', 'Info.plist'), 'utf8').catch(() => '');
  return plist.includes(MARK) ? 'nostra' : 'altra';
}

const refuse = (app: string) => new LaunchError(`${app} esiste già e non è stata creata da GitWorkspaces: non è stata toccata.`);

/** Crea o aggiorna l'app che avvia GitWorkspaces con un doppio clic e ne restituisce il percorso. */
export async function createIcon(o: { node: string; cli: string; image: string }): Promise<string> {
  const app = join(appsDir(), NAME);
  if (await ours(app) === 'altra') throw refuse(app);
  await mkdir(appsDir(), { recursive: true });
  // Si prepara accanto e si mette al suo posto già completa.
  const work = await mkdtemp(join(appsDir(), '.gitworkspaces-'));
  try {
    const contents = join(work, NAME, 'Contents');
    await mkdir(join(contents, 'MacOS'), { recursive: true });
    await mkdir(join(contents, 'Resources'));
    await writeFile(join(contents, 'Info.plist'), PLIST);
    await writeFile(join(contents, 'MacOS', 'GitWorkspaces'), launcher(o.node, o.cli), { mode: 0o755 });
    await cp(o.image, join(contents, 'Resources', 'icon.icns'));
    await rm(app, { recursive: true, force: true });
    await rename(join(work, NAME), app);
  } finally { await rm(work, { recursive: true, force: true }); }
  return app;
}

/** Elimina l'app, solo se è nata da createIcon. Restituisce il percorso, oppure null se non c'era. */
export async function removeIcon(): Promise<string | null> {
  const app = join(appsDir(), NAME);
  const found = await ours(app);
  if (found === 'assente') return null;
  if (found === 'altra') throw refuse(app);
  await rm(app, { recursive: true });
  return app;
}
