#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gitVersion } from '../src/git.mjs';
import { startServer } from '../src/server.mjs';

const HELP = `Uso: ramo [cartelle...] [opzioni]

Mostra i repository git trovati nelle cartelle indicate (predefinita: quella corrente).

  --port <n>    porta locale (predefinita: 4810, o la prima libera)
  --depth <n>   profondità massima di ricerca (predefinita: 6)
  --no-open     non aprire il browser
  --help        mostra questo aiuto`;

function fail(message) {
  console.error(`ramo: ${message}`);
  process.exit(1);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      depth: { type: 'string', default: '6' },
      'no-open': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
} catch (error) {
  fail(`${error.message}\n\n${HELP}`);
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const integer = (name, text, min, max) => {
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) fail(`--${name} deve essere un intero tra ${min} e ${max}`);
  return n;
};
const depth = integer('depth', values.depth, 0, 20);
const port = values.port === undefined ? undefined : integer('port', values.port, 1, 65535);

const roots = (positionals.length ? positionals : ['.']).map((p) => resolve(p));
for (const root of roots) {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) fail(`la cartella non esiste: ${root}`);
}

const version = await gitVersion().catch(() => fail('git non è installato o non è nel PATH'));
if (version[0] < 2 || (version[0] === 2 && version[1] < 31)) fail('serve git 2.31 o successivo');

const { url } = await startServer({ roots, depth, port }).catch((error) =>
  fail(error.code === 'EADDRINUSE' ? `la porta ${port} è già in uso` : error.message),
);
console.log(`Ramo è attivo, in sola lettura. Apri:\n${url}\n\nCtrl+C per chiudere.`);

if (!values['no-open']) {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : ['xdg-open', [url]];
  // Se il browser non parte, l'indirizzo è già stampato nel terminale.
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
