// Schermate dell'interfaccia con i repository finti della demo: node scripts/shots.mjs <folder> [scene…]
// Prima serve "pnpm build". Usa Chrome o Edge senza finestra, con un profilo temporaneo: quello dell'utente non si tocca.
// Di ogni schermata controlla anche la console e il contrasto dei testi: un problema fa uscire con 1. Per aggiungerne una basta una voce in SCENES.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WAIT_MS = 15_000;
const LARGE = { width: 1440, height: 900 };
const SMALL = { width: 1024, height: 700 };
const TABS = ['piattaforma-ui', 'portal in clienti', 'piattaforma-jdbc', 'fw-lingue', 'portal in piattaforma', 'modulo-traduzioni'];

const row = (name) => `#repositories button.open[aria-label^="${name}"]`;
const ready = async (page) => {
  await page.until(() => document.querySelector('#repositories li') && !document.querySelector('#repositories .bone') && !document.querySelector('.top [aria-busy=true]'));
};
/** Le tab salvate dalla scena precedente si chiudono: ogni scena parte uguale. */
const home = async (page) => {
  await ready(page);
  while (await page.has('button[aria-label^="Chiudi "]')) await page.click('button[aria-label^="Chiudi "]');
  await page.click('#tab-overview');
  await page.until(() => document.querySelector('app-overview') && !document.querySelector('app-overview .bone, app-overview .unknown'));
};
/** La panoramica in una delle due viste; 1 per repository, 2 per ticket. */
const overview = (view) => async (page) => {
  await main(page);
  await page.click('#tab-overview');
  await page.click(`app-segments label:nth-of-type(${view})`);
  await page.until((n) => document.querySelector(n === 1 ? 'app-repo-table' : 'app-ticket-list') && !document.querySelector('app-overview .bone'), view);
};
const select = async (page) => {
  await overview(1)(page);
  for (const name of ['piattaforma-ui', 'piattaforma-jdbc', 'piattaforma-utils', 'piattaforma-dao', 'modulo-acquisti']) await page.click(`input[aria-label="Seleziona ${name}"]`);
};
const preview = async (page) => {
  await overview(2)(page);
  await page.click('[data-action=push]');
  await page.until(() => document.querySelector('.dialog [data-row]'));
};
const main = async (page) => {
  await home(page);
  for (const name of ['feature/PIA-704', ...TABS.slice(0, 2)]) await page.click(row(name));
};
const proposals = async (page, { projects }) => {
  await page.until(() => document.querySelector('input[name=folder]'));
  await page.type('input[name=folder]', projects);
  await page.click('button[type=submit]');
  await page.until(() => document.querySelector('app-workspace-setup li'));
};

/** Nella pagina: aggiunge workspace con questi nomi e toglie quelli aggiunti prima. */
async function extraWorkspaces(names) {
  const headers = { 'x-gitworkspaces-token': localStorage.getItem('gitworkspaces-token'), 'content-type': 'application/json' };
  const list = (await (await fetch('/api/workspaces', { headers })).json()).filter((w) => !w.id.startsWith('extra-'));
  const more = names.map((name, n) => ({ ...list[1], id: `extra-${n}`, name, favorites: [], order: [] }));
  await fetch('/api/workspaces', { method: 'PUT', headers, body: JSON.stringify([...list, ...more]) });
}

/** Eseguite in ordine. server: 'demo' (predefinito) o 'first-run'; guest: senza sessione; hover: il puntatore resta dov'è; fresh: repository appena creati, perché la scena li cambia; hold e block: richieste senza risposta o rifiutate; stop: il server si ferma a pagina aperta. */
const SCENES = [
  { name: 'main-light', run: async (page) => { await main(page); await page.click('#tab-overview'); } },
  { name: 'main-dark', dark: true, run: async (page) => { await main(page); await page.click('#tab-overview'); } },
  { name: 'repo-light', run: async (page) => { await main(page); await page.click('[role=tab][aria-label^="piattaforma-core feature"]'); } },
  { name: 'repo-dark', dark: true, run: async (page) => { await main(page); await page.click('[role=tab][aria-label^="piattaforma-core feature"]'); } },
  { name: 'search', run: async (page) => { await main(page); await page.type('input[type=search]', 'pia-704'); }, after: (page) => page.type('input[type=search]', '') },
  { name: 'search-empty', dark: true, run: async (page) => { await main(page); await page.type('input[type=search]', 'inesistente'); }, after: (page) => page.type('input[type=search]', '') },
  { name: 'filter', run: async (page) => { await main(page); await page.click('.filters button:nth-child(2)'); }, after: (page) => page.click('.filters button:nth-child(2)') },
  { name: 'row-hover', hover: true, run: async (page) => { await main(page); await page.hover(row('piattaforma-jdbc')); await page.until(() => document.querySelector('.hint')); } },
  { name: 'keyboard', dark: true, run: async (page) => { await main(page); await page.type('input[type=search]', ''); await page.press('ArrowDown'); await page.press('ArrowDown'); await page.until(() => document.querySelector('.hint')); } },
  { name: 'overview-tickets', run: overview(2) },
  { name: 'overview-tickets-dark', dark: true, run: overview(2) },
  { name: 'overview-container', run: async (page) => {
    await overview(2)(page);
    await page.click('[data-ticket="PIA-600"] .others');
    await page.evaluate(() => document.querySelector('[data-ticket="PIA-600"]').scrollIntoView({ block: 'start' }));
  }, after: (page) => page.click('[data-ticket="PIA-600"] .others') },
  { name: 'overview-end', run: async (page) => { await overview(2)(page); await page.evaluate(() => { const scroller = document.querySelector('app-overview .scroll'); scroller.scrollTop = scroller.scrollHeight; }); } },
  { name: 'overview-repositories', run: overview(1) },
  { name: 'overview-repositories-dark', dark: true, run: overview(1) },
  { name: 'selection', run: select },
  { name: 'selection-dark', dark: true, run: select },
  { name: 'overview-small', size: SMALL, run: overview(2) },
  { name: 'overview-small-repositories', size: SMALL, run: async (page) => { await select(page); } },
  { name: 'overview-loading', hold: '*/api/tickets*', run: async (page) => { await ready(page); await page.click('#tab-overview'); await page.click('app-segments label:nth-of-type(2)'); await page.until(() => document.querySelector('app-overview .waiting')); } },
  { name: 'push-preview', run: preview },
  { name: 'push-preview-dark', dark: true, run: preview },
  { name: 'push-preview-small', size: SMALL, run: preview },
  { name: 'pull-preview', run: async (page) => { await overview(2)(page); await page.click('[data-action=pull]'); await page.until(() => document.querySelector('.dialog .fold')); await page.click('.dialog .fold'); } },
  { name: 'loading', hold: '*/api/repos*', run: (page) => page.until(() => document.querySelector('#repositories .bone')) },
  { name: 'start-failed', block: '*/api/workspaces*', run: (page) => page.until(() => document.querySelector('.message .button')) },
  { name: 'many-tabs-small', size: SMALL, run: async (page) => { await home(page); for (const name of TABS) await page.click(row(name)); await page.click('[role=tab][aria-label^="piattaforma-jdbc"]'); } },
  { name: 'settings-light', run: async (page) => { await main(page); await page.click('button[aria-label="Impostazioni del workspace"]'); await page.until(() => document.querySelector('.dialog')); } },
  { name: 'settings-dark', dark: true, run: async (page) => { await main(page); await page.click('button[aria-label="Impostazioni del workspace"]'); await page.until(() => document.querySelector('.dialog')); } },
  { name: 'settings-errors-small', size: SMALL, run: async (page) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.type('input[name=name]', '');
    await page.type('input[name=ticketPattern]', '[');
    await page.click('input[name=autoFetch]');
    await page.click('.dialog-foot .primary');
    await page.until(() => document.querySelectorAll('.dialog .error').length === 2);
    await page.click('.dialog-foot .button:not(.primary)');
  } },
  { name: 'add-workspace', run: async (page, server) => { await main(page); await page.click('button[aria-label="Aggiungi workspace"]'); await proposals(page, server); } },
  { name: 'workspace-menu', size: SMALL, run: async (page) => {
    await home(page);
    await page.evaluate(extraWorkspaces, ['Portale clienti', 'Strumenti interni', 'Archivio']);
    await page.click('button[aria-label^="Altri workspace"]');
    await page.until(() => document.querySelector('.menu'));
  }, after: (page) => page.evaluate(extraWorkspaces, []) },
  { name: 'fetch-running', run: async (page) => { await overview(2)(page); await page.click('[data-action=fetch]'); await page.until(() => document.querySelectorAll('.dialog .ok').length > 15); } },
  { name: 'push-running', fresh: true, run: async (page) => { await preview(page); await page.click('.dialog-foot .primary'); await page.until(() => document.querySelectorAll('.dialog .ok').length > 3 && document.querySelector('.dialog .result.bad')); } },
  { name: 'push-results', fresh: true, run: async (page) => {
    await preview(page);
    await page.click('.dialog-foot .primary');
    await page.until(() => document.querySelector('.dialog .result.bad') && document.querySelector('.dialog-foot .primary'));
  } },
  // La finestra si chiude, il push continua e si vede nella barra in basso.
  { name: 'push-background', fresh: true, run: async (page) => {
    await preview(page);
    await page.click('.dialog-foot .primary');
    await page.until(() => document.querySelectorAll('.dialog .ok').length > 3);
    await page.click('.dialog button[aria-label="Chiudi la finestra"]');
    await page.until(() => document.querySelector('app-status-bar .run'));
  } },
  { name: 'first-run', server: 'first-run', run: (page) => page.until(() => document.querySelector('input[name=folder]')) },
  { name: 'first-run-proposals', server: 'first-run', run: proposals },
  { name: 'first-run-proposals-dark', server: 'first-run', dark: true, run: proposals },
  { name: 'session-expired', guest: true, run: (page) => page.until(() => document.querySelector('.message')) },
  { name: 'session-expired-dark', guest: true, dark: true, run: (page) => page.until(() => document.querySelector('.message')) },
  { name: 'unreachable', stop: true, run: async (page, server) => { await main(page); await server.stop(); await page.until(() => document.querySelector('.strip')); } },
];

function browserPath() {
  if (process.env.GITWORKSPACES_SHOTS_BROWSER) return process.env.GITWORKSPACES_SHOTS_BROWSER;
  const found = {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    win32: [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
      .flatMap((dir) => [join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]),
  }[process.platform] ?? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge'];
  const path = found.find(existsSync);
  if (!path) throw new Error('Non trovo Chrome o Edge: indica il programma con GITWORKSPACES_SHOTS_BROWSER.');
  return path;
}

const ended = (child) => new Promise((ok) => { if (child.exitCode !== null || child.signalCode !== null) ok(); else child.once('exit', ok); });

async function startDemo(...args) {
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'demo.mjs'), '0', ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  let text = '';
  let wake = () => {};
  child.stdout.setEncoding('utf8').on('data', (chunk) => { text += chunk; wake(); });
  child.once('exit', () => wake());
  const match = async (pattern) => {
    for (;;) {
      const found = pattern.exec(text);
      if (found) return found;
      if (child.exitCode !== null) throw new Error(`La demo è finita prima del tempo:\n${text}`);
      await new Promise((ok) => { wake = ok; });
    }
  };
  const address = /(http:\/\/127\.0\.0\.1:\d+)\/#c=\S+/;
  const origin = (await match(address))[1];
  return {
    origin,
    projects: (await match(/^Repository in (.+)$/m))[1],
    /** Il codice vale una volta sola: se ne chiede uno per ogni pagina. */
    async address() { text = ''; child.stdin.write('\n'); return (await match(address))[0]; },
    async stop() { child.kill('SIGTERM'); await ended(child); },
  };
}

async function startBrowser() {
  const profile = mkdtempSync(join(tmpdir(), 'gitworkspaces-shots-'));
  const child = spawn(browserPath(), [
    '--headless=new', '--force-device-scale-factor=2', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--use-mock-keychain', '--password-store=basic', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise((ok, ko) => {
    let text = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { text += chunk; const found = /ws:\/\/\S+/.exec(text); if (found) ok(found[0]); });
    child.once('error', ko);
    child.once('exit', () => ko(new Error(`Il browser non è partito:\n${text}`)));
  });
  const socket = new WebSocket(url);
  await new Promise((ok, ko) => { socket.onopen = ok; socket.onerror = ko; });
  const waiting = new Map();
  const listeners = new Map();
  let last = 0;
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params, sessionId } = JSON.parse(data);
    if (method) { listeners.get(sessionId)?.(method, params); return; }
    const { ok, ko } = waiting.get(id);
    waiting.delete(id);
    if (error) ko(new Error(error.message)); else ok(result);
  };
  return {
    send: (method, params = {}, sessionId) => new Promise((ok, ko) => { waiting.set(++last, { ok, ko }); socket.send(JSON.stringify({ id: last, method, params, sessionId })); }),
    listen: (session, listener) => listeners.set(session, listener),
    async stop() {
      child.kill();
      await ended(child);
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

async function openPage(browser, { guest, dark, hover, hold, block, size = LARGE }) {
  const context = guest ? (await browser.send('Target.createBrowserContext')).browserContextId : undefined;
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: context });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.send(method, params, sessionId);
  const problems = [];
  browser.listen(sessionId, (method, params) => {
    if (method === 'Log.entryAdded' && params.entry.level === 'error') problems.push(`console: ${params.entry.text} ${params.entry.url ?? ''}`);
    if (method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(params.type)) problems.push(`console: ${params.args.map((a) => a.value ?? a.description).join(' ')}`);
    if (method === 'Runtime.exceptionThrown') problems.push(`errore: ${params.exceptionDetails.exception?.description ?? params.exceptionDetails.text}`);
  });
  for (const domain of ['Page', 'Runtime', 'Log']) await send(`${domain}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 2, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  if (hold) await send('Fetch.enable', { patterns: [{ urlPattern: hold }] });
  if (block) { await send('Network.enable'); await send('Network.setBlockedURLs', { urls: [block] }); }

  const evaluate = async (fn, ...args) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const until = async (fn, ...args) => {
    for (const end = Date.now() + WAIT_MS; Date.now() < end; await new Promise((ok) => setTimeout(ok, 50))) if (await evaluate(`(...args) => Boolean((${fn})(...args))`, ...args)) return;
    throw new Error(`Non succede: ${fn} ${args.join(' ')}`);
  };
  const point = async (selector) => {
    await until((s) => document.querySelector(s), selector);
    return evaluate((s) => {
      const element = document.querySelector(s);
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2 };
    }, selector);
  };
  const press = async (key, code = 0) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code }); };
  const mouse = (type, at, more = {}) => send('Input.dispatchMouseEvent', { type, ...at, ...more });
  return {
    problems, evaluate, until, press,
    goto: (url) => send('Page.navigate', { url }),
    has: (selector) => evaluate((s) => document.querySelector(s) !== null, selector),
    async hover(selector) { await mouse('mouseMoved', await point(selector)); },
    async click(selector) {
      const at = await point(selector);
      await mouse('mouseMoved', at);
      for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, at, { button: 'left', clickCount: 1 });
      await evaluate(() => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok))));
    },
    async type(selector, text) {
      await until((s) => document.querySelector(s), selector);
      await evaluate((s) => { const field = document.querySelector(s); field.focus(); field.select(); }, selector);
      if (text) await send('Input.insertText', { text });
      else await press('Delete', 46);
    },
    async save(file) {
      if (!hover) await mouse('mouseMoved', { x: size.width / 2, y: size.height - 2 });
      // Le transizioni brevi finiscono prima dello scatto.
      await evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
      problems.push(...await evaluate(lowContrast), ...await evaluate(outside));
      writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    },
    close: () => browser.send('Target.closeTarget', { targetId }),
  };
}

/** Nella pagina: testi sotto 4,5:1, contando trasparenze e sfumature (vale il punto peggiore). Ciò che è disabilitato è escluso. */
function lowContrast() {
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  const read = (color) => { pixel.clearRect(0, 0, 1, 1); pixel.fillStyle = color; pixel.fillRect(0, 0, 1, 1); const [r, g, b, a] = pixel.getImageData(0, 0, 1, 1).data; return [r, g, b, a / 255]; };
  const over = (top, under) => [0, 1, 2].map((n) => top[n] * top[3] + under[n] * (1 - top[3]));
  const light = (color) => { const [r, g, b] = color.map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const behind = (element) => {
    if (!element) return [[255, 255, 255]];
    const { backgroundColor, backgroundImage } = getComputedStyle(element);
    const stops = backgroundImage.includes('gradient') && backgroundImage.match(/(?:rgba?|color|oklch|oklab)\([^()]*\)/g);
    const layers = (stops || [backgroundColor]).map(read);
    if (layers.every((layer) => layer[3] === 1)) return layers;
    return layers.flatMap((layer) => behind(element.parentElement).map((under) => over(layer, under)));
  };
  const found = new Map();
  const check = (element, color, text) => {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height || element.closest('.unseen, [aria-disabled=true], :disabled, .ruler')) return;
    const worst = Math.min(...behind(element).map((under) => ratio(over(read(color), under), under)));
    if (worst < 4.5) found.set(`${element.tagName}.${element.className} ${color}`, `contrasto ${worst.toFixed(2)}: "${text.trim().slice(0, 40)}" (${element.tagName.toLowerCase()}.${element.className})`);
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (walker.currentNode.data.trim()) check(walker.currentNode.parentElement, getComputedStyle(walker.currentNode.parentElement).color, walker.currentNode.data);
  for (const field of document.querySelectorAll('input:not([type=checkbox], [type=radio])')) check(field, field.value ? getComputedStyle(field).color : getComputedStyle(field, '::placeholder').color, field.value || field.placeholder);
  return [...found.values()];
}

/** Nella pagina: pulsanti e campi che escono dalla finestra o dal loro contenitore senza che si possano raggiungere scorrendo. */
function outside() {
  return [...document.querySelectorAll('button, input:not(.unseen), kbd, app-badge')].filter((element) => {
    const { left, right, width } = element.getBoundingClientRect();
    return width > 0 && !element.closest('.scroller, .ruler, .unseen') && (left < -1 || right > innerWidth + 1);
  }).map((element) => `fuori dalla finestra: ${element.getAttribute('aria-label') ?? element.textContent.trim()}`);
}

const [target, ...only] = process.argv.slice(2);
if (!target) { console.error('Uso: node scripts/shots.mjs <folder> [scene…]'); process.exit(1); }
const unknown = only.filter((name) => !SCENES.some((scene) => scene.name === name));
if (unknown.length) { console.error(`Scene sconosciute: ${unknown.join(', ')}. Ci sono: ${SCENES.map((s) => s.name).join(', ')}`); process.exit(1); }
const folder = resolve(target);
mkdirSync(folder, { recursive: true });
const scenes = SCENES.filter((scene) => !only.length || only.includes(scene.name));

const servers = new Map();
let browser;
let failed = false;
try {
  browser = await startBrowser();
  for (const scene of scenes) {
    const kind = scene.server ?? 'demo';
    if (scene.fresh && servers.has(kind)) { await servers.get(kind).stop(); servers.delete(kind); }
    if (!servers.has(kind)) servers.set(kind, await startDemo(...(kind === 'demo' ? [] : [`--${kind}`])));
    const server = servers.get(kind);
    const page = await openPage(browser, scene);
    await page.goto(scene.guest ? server.origin : await server.address());
    await scene.run(page, server);
    await page.save(join(folder, `${scene.name}.png`));
    await scene.after?.(page);
    await page.close();
    // Con il server fermo o le richieste rifiutate gli errori di rete nella console sono quelli attesi.
    const problems = page.problems.filter((text) => !((scene.stop || scene.block) && text.includes('ERR_')));
    console.log(`${scene.name}.png${problems.map((text) => `\n  ${text}`).join('')}`);
    failed ||= problems.length > 0;
  }
} finally {
  await browser?.stop();
  for (const server of servers.values()) await server.stop();
}
if (failed) process.exitCode = 1;
