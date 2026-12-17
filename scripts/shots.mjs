// Schermate dell'interfaccia con i repository finti della demo: node scripts/shots.mjs <folder> [scene…]
// Prima serve "pnpm build". Usa Chrome o Edge senza finestra, con profilo e cartella personale temporanei: quelli dell'utente non si toccano.
// Nessuna attesa è senza limite, e neanche una scena intera: finisce sempre.
// Di ogni schermata controlla anche la console e il contrasto dei testi: un problema fa uscire con 1. Per aggiungerne una basta una voce in SCENES.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WAIT_MS = 15_000;
const ANSWER_MS = 30_000;
const START_MS = 60_000;
const STOP_MS = 5_000;
const SCENE_MS = 90_000;
const LARGE = { width: 1440, height: 900 };
const SMALL = { width: 1024, height: 700 };
const TABS = ['piattaforma-ui', 'portal in clienti', 'piattaforma-jdbc', 'fw-lingue', 'portal in piattaforma', 'modulo-traduzioni'];

const row = (name) => `#repositories button.open[aria-label^="${name}"]`;
const ready = async (page) => {
  await page.until(() => document.querySelector('#repositories li') && !document.querySelector('#repositories .bone') && !document.querySelector('.top [aria-busy=true]'));
  // I numeri degli altri workspace arrivano dopo e spostano ciò che sta alla loro destra.
  await page.until(() => !document.querySelector('#ws-gestionale') || document.querySelector('#ws-gestionale app-badge'));
};
/** Della tab tagliata dal bordo il pulsante è nascosto finché non si fa posto: prima le altre. Se un clic non ne chiude una, ci si ferma. */
const closeTabs = async (page) => {
  const count = () => page.evaluate(() => document.querySelectorAll('button[aria-label^="Chiudi "]').length);
  for (let left = await count(); left > 0; left = await count()) {
    await page.click('.tab:not(.cut) > button[aria-label^="Chiudi "]');
    await page.until((n) => document.querySelectorAll('button[aria-label^="Chiudi "]').length < n, left);
  }
};
/** Le tab salvate dalla scena precedente si chiudono: ogni scena parte uguale. */
const home = async (page) => {
  await ready(page);
  await closeTabs(page);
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
/** La finestra ignora i comandi dati appena cambia ciò che mostra: aspetta come farebbe chi legge. */
const read = (page) => page.evaluate(() => new Promise((ok) => setTimeout(ok, 600)));
const push = async (page) => {
  await preview(page);
  await read(page);
  await page.click('.dialog-foot .primary');
};
const pushed = async (page) => {
  await push(page);
  await page.until(() => document.querySelector('.dialog .result.bad') && /Riprova/.test(document.querySelector('.dialog-foot').textContent));
};
const filtered = (view, text) => async (page) => { await overview(view)(page); await page.type('.filter input', text); await page.until(() => /mostrat/.test(document.querySelector('[data-action=push]').textContent)); };
const unfiltered = (page) => page.type('.filter input', '');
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

/** Nella pagina: il grafo, il file scelto e, se è di un linguaggio noto, i suoi colori ci sono. */
const painted = (page) => page.until(() => document.querySelector('app-graph .row') && document.querySelector('app-diff-view :is(.keyword, .name, .value, .comment)') && !document.querySelector('app-repo-tab .bar .bone'));
/** Tab di un repository; con un workspace, uno dei suoi: serve il server "graph". */
const repository = async (page, name, workspace) => {
  await home(page);
  if (workspace && await page.has(`#ws-${workspace}`)) await page.click(`#ws-${workspace}`);
  else if (workspace) { // nella finestra piccola può essere finito nel menù
    await page.click('button[aria-label^="Altri workspace"]');
    await page.click(`.menu button[aria-label^="${workspace[0].toUpperCase()}${workspace.slice(1)}"]`);
  }
  if (workspace) await ready(page);
  await closeTabs(page);
  await page.click(row(name));
  await page.until(() => document.querySelector('app-graph .row, app-graph app-empty'));
};
const files = async (page, name) => { await page.until((n) => [...document.querySelectorAll('app-file-list .file')].some((f) => f.getAttribute('aria-label').includes(n)), name); await page.evaluate((n) => [...document.querySelectorAll('app-file-list .file')].find((f) => f.getAttribute('aria-label').includes(n)).click(), name); await page.until((n) => document.querySelector('app-file-diff h2')?.textContent.startsWith(n) && document.querySelector('app-diff-view :is(.line, app-empty)'), name.split('/').at(-1)); };
/** Nella pagina: i pulsanti in alto sanno già che cosa segue il branch. */
const settled = (page) => page.until(() => document.querySelector('app-repo-actions .primary') && !/Lettura del branch|Controllo che cosa/.test(document.querySelector('app-repo-actions').textContent) && !document.getAnimations().some((a) => a.effect.getTiming().iterations !== Infinity));
const MESSAGE = 'feat: la cache segue la transazione corrente\n\nI valori letti dentro una transazione restano privati\nfino al commit.';
const write = (page, text) => page.type('app-commit-form textarea', text);
/** Come write, ma alla fine il campo non ha più il fuoco. */
const written = async (page, text) => { await write(page, text); await page.evaluate(() => document.activeElement.blur()); };
const unwritten = (page) => write(page, '');
/** Un repository del workspace con le situazioni del lavoro quotidiano. */
const work = async (page, name) => { await repository(page, name, 'prove'); await settled(page); };
const button = (page, where, text) => page.evaluate((w, t) => { const all = [...document.querySelectorAll(`${w} button`)]; const found = all.find((b) => b.textContent.includes(t)); document.querySelector('[data-shot]')?.removeAttribute('data-shot'); if (!found) throw new Error(`Nessun pulsante "${t}" tra: ${all.map((b) => b.textContent.trim()).join(', ')}`); found.setAttribute('data-shot', ''); }, where, text).then(() => page.click('[data-shot]'));
const outcome = (page, where = 'app-job-output') => page.until((w) => document.querySelector(`${w} .line:not(.running)`), where);
const forcing = async (page, name) => {
  await work(page, name);
  if (name === 'divergente') { await button(page, 'app-repo-actions', 'Push'); await button(page, '.strangers', 'Push forzato'); } else await button(page, 'app-repo-actions', 'Push forzato');
  await page.until(() => document.querySelector('.dialog section li'));
  await read(page);
};
const rewritten = async (page) => { await work(page, 'riscritto-da-altri'); await button(page, 'app-repo-actions', 'Push'); await page.until(() => document.querySelector('.strangers code')); await settled(page); };
const cache = async (page) => {
  await home(page);
  for (const name of ['piattaforma-cache', 'portal in clienti', 'piattaforma-ui']) await page.click(row(name));
  await page.click('[role=tab][aria-label^="piattaforma-cache"]');
  await files(page, 'TransactionCache.java');
  await painted(page);
  await settled(page);
};
const commitNamed = async (page, text) => {
  await page.until((t) => [...document.querySelectorAll('app-graph .row')].some((r) => r.textContent.includes(t)), text);
  await page.evaluate((t) => [...document.querySelectorAll('app-graph .row')].find((r) => r.textContent.includes(t)).click(), text);
  await page.until((t) => document.querySelector('app-commit-detail h2')?.textContent.includes(t) && document.querySelector('app-diff-view .line'), text);
};
const details = async (page) => { await cache(page); await commitNamed(page, 'pannello delle cache'); await files(page, 'cache-panel.component.ts'); await painted(page); };

/** Nella pagina: numeri di riga che non stanno fermi quando il diff scorre di lato. */
function movedGutters() {
  const scroller = document.querySelector('app-diff-view .scroller');
  const { left } = scroller.getBoundingClientRect();
  const kinds = new Set();
  const moved = [...document.querySelectorAll('app-diff-view .line, app-diff-view .hunk')].filter((row) => {
    kinds.add(row.className.split(' ').at(-1));
    return Math.abs(row.firstElementChild.getBoundingClientRect().left - left) > 1;
  });
  const missing = ['context', 'add', 'del'].filter((kind) => !kinds.has(kind));
  return [...(scroller.scrollLeft < 200 ? ['il diff non è scorso di lato'] : []), ...missing.map((kind) => `nessuna riga ${kind} da controllare`), ...new Set(moved.map((row) => `numeri di riga spostati: ${row.className}`))];
}
/** Nella pagina: testi e note che escono dalla loro riga colorata. */
function uncovered() {
  return [...document.querySelectorAll('app-diff-view .line')].flatMap((row) => {
    const right = Math.max(...[...row.querySelectorAll('code span, em')].map((part) => part.getBoundingClientRect().right));
    const out = Math.round(right - row.getBoundingClientRect().right);
    return out > 1 ? [`testo fuori dalla riga colorata di ${out} px`] : [];
  });
}
/** Nella pagina: colonne del grafo fuori dalle misure decise, qualunque sia la larghezza. */
function crampedGraph() {
  const graph = document.querySelector('app-graph').getBoundingClientRect().width;
  const rows = [...document.querySelectorAll('app-graph .row')];
  const least = Math.min(...rows.map((row) => row.querySelector('.what').getBoundingClientRect().width));
  const lanes = rows[0].querySelector('.lanes').getBoundingClientRect().width;
  return [...(least < 219.5 ? [`messaggio largo ${Math.round(least)} px, meno di 220`] : []), ...(lanes > Math.max(96, Math.min(260, graph * 0.3)) + 1 ? [`colonna del grafo larga ${Math.round(lanes)} px su ${Math.round(graph)}`] : []),
    ...(document.querySelector('app-graph .crowd') ? [] : ['nessuna riga dice quante corsie non si vedono'])];
}
/** Che cosa si vede davvero intorno a un elemento con il fuoco: su ogni lato deve esserci la linea del fuoco, non coperta da altro. */
const ring = async (page, selector) => {
  await page.press('Tab', 9);
  await page.evaluate((s) => document.querySelector(s).focus(), selector);
  const covered = await page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d', { willReadFrequently: true });
    const probe = document.createElement('i');
    probe.style.color = 'var(--accent)';
    document.body.append(probe);
    canvas.fillStyle = getComputedStyle(probe).color;
    probe.remove();
    canvas.fillRect(0, 0, 1, 1);
    const accent = canvas.getImageData(0, 0, 1, 1).data.slice(0, 3);
    canvas.drawImage(image, 0, 0);
    const { width, height } = image;
    const all = canvas.getImageData(0, 0, width, height).data;
    const is = (x, y) => [0, 1, 2].every((n) => Math.abs(all[(y * width + x) * 4 + n] - accent[n]) < 24);
    const margin = 24; // gli angoli possono essere arrotondati
    const share = (length, at) => { let hit = 0; for (let n = margin; n < length - margin; n++) if (at(n)) hit++; return hit / (length - 2 * margin); };
    const sides = { sopra: (d) => share(width, (n) => is(n, d)), sotto: (d) => share(width, (n) => is(n, height - 1 - d)), sinistra: (d) => share(height, (n) => is(d, n)), destra: (d) => share(height, (n) => is(width - 1 - d, n)) };
    return Object.entries(sides).filter(([, side]) => Math.max(...[0, 1, 2, 3].map(side)) < 0.95).map(([name]) => name);
  }, await page.clip(selector));
  return covered.map((side) => `fuoco coperto ${side}: ${selector}`);
};

/** Nella pagina: aggiunge workspace con questi nomi e toglie quelli aggiunti prima. */
async function extraWorkspaces(names) {
  const headers = { 'x-gitworkspaces-token': localStorage.getItem('gitworkspaces-token'), 'content-type': 'application/json' };
  const list = (await (await fetch('/api/workspaces', { headers })).json()).filter((w) => !w.id.startsWith('extra-'));
  const more = names.map((name, n) => ({ ...list[1], id: `extra-${n}`, name, favorites: [], order: [] }));
  await fetch('/api/workspaces', { method: 'PUT', headers, body: JSON.stringify([...list, ...more]) });
}

/** Nella pagina: dà un altro nome a un workspace. */
async function renameWorkspace(id, name) {
  const headers = { 'x-gitworkspaces-token': localStorage.getItem('gitworkspaces-token'), 'content-type': 'application/json' };
  const list = await (await fetch('/api/workspaces', { headers })).json();
  await fetch('/api/workspaces', { method: 'PUT', headers, body: JSON.stringify(list.map((w) => (w.id === id ? { ...w, name } : w))) });
}

/** Eseguite in ordine. server: 'demo' (predefinito) o 'first-run'; guest: senza sessione; hover: il puntatore resta dov'è; fresh: repository appena creati, perché la scena li cambia; script: eseguito nella pagina prima del resto; hold e block: richieste senza risposta o rifiutate; stop: il server si ferma a pagina aperta; check: problemi che si vedono solo con la pagina disegnata. */
const SCENES = [
  { name: 'main-light', run: async (page) => { await main(page); await page.click('#tab-overview'); } },
  { name: 'main-dark', dark: true, run: async (page) => { await main(page); await page.click('#tab-overview'); } },
  { name: 'repo-light', run: async (page) => { await main(page); await page.click('[role=tab][aria-label^="piattaforma-core feature"]'); await settled(page); } },
  { name: 'repo-dark', dark: true, run: async (page) => { await main(page); await page.click('[role=tab][aria-label^="piattaforma-core feature"]'); await settled(page); } },
  { name: 'repository', run: async (page) => { await cache(page); await written(page, MESSAGE); }, after: unwritten },
  { name: 'repository-dark', dark: true, run: async (page) => { await cache(page); await written(page, MESSAGE); }, after: unwritten },
  { name: 'repository-small', size: SMALL, run: async (page) => { await cache(page); await written(page, MESSAGE); }, after: unwritten },
  { name: 'staging-selection', server: 'graph', hover: true, run: async (page) => {
    await work(page, 'controlli-lenti');
    await files(page, 'colonne.ts');
    await page.click('app-changes app-file-list .file:nth-child(1)');
    await page.click('app-changes app-file-list .file:nth-child(3)', { shift: true });
    await page.hover('app-changes app-file-list .file:nth-child(2) .act');
    await page.until(() => document.querySelector('.hint'));
  } },
  { name: 'commit-running', server: 'graph', fresh: true, run: async (page) => {
    await work(page, 'controlli-lenti');
    await write(page, 'PIA-740 formato delle righe esportate');
    await page.click('app-commit-form .primary');
    await page.until(() => /3\/20 superati/.test(document.querySelector('app-changes pre')?.textContent));
  } },
  // Ricaricata durante il commit, la pagina lo ritrova con il suo output e il messaggio.
  { name: 'commit-reloaded', server: 'graph', fresh: true, dark: true, run: async (page) => {
    await work(page, 'controlli-lenti');
    await write(page, 'PIA-740 formato delle righe esportate');
    await page.click('app-commit-form .primary');
    await page.until(() => /1\/20 superati/.test(document.querySelector('app-changes pre')?.textContent));
    await page.reload();
    await page.until(() => /5\/20 superati/.test(document.querySelector('app-changes pre')?.textContent) && document.querySelector('app-commit-form textarea').value.startsWith('PIA-740'));
  } },
  { name: 'commit-failed', server: 'graph', fresh: true, run: async (page) => {
    await work(page, 'controlli-falliti');
    await write(page, 'PIA-741 arrotonda gli importi\n\nDue decimali ovunque, anche nei totali.');
    await page.click('app-commit-form .primary');
    await outcome(page, 'app-changes');
  } },
  { name: 'commit-amend', server: 'graph', dark: true, run: async (page) => { await work(page, 'controlli-falliti'); await page.click('app-commit-form input'); await page.until(() => document.querySelector('app-commit-form textarea').value.includes('decimali') && /push forzato/.test(document.querySelector('app-commit-form').textContent)); }, after: (page) => page.click('app-commit-form input') },
  { name: 'branches', server: 'graph', run: async (page) => { await work(page, 'modifiche-in-corso'); await page.click('app-branch-menu button'); await page.until(() => document.querySelectorAll('.panel .option').length > 3); } },
  { name: 'new-branch', server: 'graph', run: async (page) => { await work(page, 'modifiche-in-corso'); await button(page, 'app-repo-actions', 'Nuovo branch'); await page.type('.dialog input', 'feature/PIA-748-avatar'); } },
  { name: 'new-branch-invalid-dark', server: 'graph', dark: true, size: SMALL, run: async (page) => { await work(page, 'modifiche-in-corso'); await button(page, 'app-repo-actions', 'Nuovo branch'); await page.type('.dialog input', 'feature/PIA-746-profilo'); } },
  { name: 'switch-dirty', server: 'graph', run: async (page) => {
    await work(page, 'modifiche-in-corso');
    await page.click('app-branch-menu button');
    await page.type('.panel input', 'develop');
    await page.press('Enter', 13);
    await outcome(page);
  } },
  { name: 'push-diverged', server: 'graph', run: async (page) => { await work(page, 'divergente'); await button(page, 'app-repo-actions', 'Push'); await page.until(() => document.querySelector('.strangers')); } },
  { name: 'push-rewritten', server: 'graph', run: rewritten },
  { name: 'push-rewritten-dark', server: 'graph', dark: true, run: rewritten },
  { name: 'push-removed', server: 'graph', run: async (page) => { await work(page, 'tolto-da-altri'); await button(page, 'app-repo-actions', 'Push'); await page.until(() => document.querySelector('.strangers')); await settled(page); } },
  { name: 'force-push', server: 'graph', run: (page) => forcing(page, 'corretto-dopo-il-push') },
  { name: 'force-push-dark', server: 'graph', dark: true, run: (page) => forcing(page, 'corretto-dopo-il-push') },
  { name: 'force-push-others', server: 'graph', run: (page) => forcing(page, 'divergente') },
  { name: 'force-push-others-dark', server: 'graph', dark: true, run: async (page) => { await forcing(page, 'divergente'); await page.click('.dialog input.check'); } },
  { name: 'push-protected', server: 'graph', run: async (page) => { await work(page, 'branch-protetto'); await button(page, 'app-repo-actions', 'Push'); await page.until(() => document.querySelector('.dialog li')); } },
  { name: 'push-rejected', run: async (page) => { await home(page); await page.click(row('piattaforma-dao')); await settled(page); await button(page, 'app-repo-actions', 'Push'); await outcome(page); } },
  { name: 'merge-resolved', server: 'graph', run: async (page) => { await work(page, 'merge-risolto'); await page.until(() => document.querySelector('app-commit-form textarea').value); } },
  { name: 'rebase-conflict-dark', server: 'graph', dark: true, run: async (page) => { await work(page, 'rebase-a-meta'); await page.until(() => document.querySelector('app-diff-view .line')); } },
  { name: 'commit-details', run: details },
  { name: 'commit-details-dark', dark: true, run: details },
  { name: 'commit-details-small', size: SMALL, run: details },
  { name: 'diff-conflict', run: async (page) => { await home(page); await page.click(row('portal in clienti')); await page.until(() => document.querySelector('app-graph .row') && document.querySelector('app-diff-view .line')); } },
  { name: 'commit-merge', run: async (page) => { await cache(page); await commitNamed(page, 'Merge branches'); } },
  { name: 'diff-languages', dark: true, run: async (page) => { await details(page); await files(page, 'V12__cache.sql'); await painted(page); } },
  { name: 'branch-menu', run: async (page) => { await cache(page); await page.click('app-scope-menu button'); await page.until(() => document.querySelector('.panel .option')); } },
  { name: 'diff-long', server: 'graph', run: async (page) => {
    await repository(page, 'file-di-ogni-tipo', 'prove');
    await files(page, 'Listino.java');
    await painted(page);
    await page.evaluate(() => { document.querySelector('app-diff-view .scroller').scrollTop = 60_000; });
    await page.until(() => document.querySelector('app-diff-view .line i:nth-child(2)')?.textContent > 1000 && document.querySelector('app-diff-view .value'));
  } },
  { name: 'diff-scrolled', server: 'graph', run: async (page) => {
    await repository(page, 'file-di-ogni-tipo', 'prove');
    await files(page, 'larghe.ts');
    await painted(page);
    await page.evaluate(() => document.querySelector('app-diff-view .scroller').scrollTo(420, 40));
    await page.until(() => document.querySelector('app-diff-view .scroller').scrollLeft > 200);
  }, check: (page) => page.evaluate(movedGutters) },
  { name: 'diff-wide-letters', server: 'graph', run: async (page) => { await repository(page, 'file-di-ogni-tipo', 'prove'); await files(page, 'ideogrammi.txt'); await page.until(() => document.querySelector('app-diff-view em')); await page.evaluate(() => document.querySelector('app-diff-view .scroller').scrollTo(1e6, 0)); },
    check: (page) => page.evaluate(uncovered) },
  { name: 'graph-lanes-small', size: SMALL, server: 'graph', run: async (page) => {
    await repository(page, 'molte-corsie', 'prove');
    await page.evaluate(() => { document.querySelector('app-graph .scroller').scrollTop = 700; });
    await page.until(() => document.querySelector('app-graph .scroller').scrollTop === 700);
  }, check: (page) => page.evaluate(crampedGraph) },
  { name: 'focus-graph', server: 'graph', run: async (page) => { await repository(page, 'molte-corsie', 'prove'); await commitNamed(page, 'Merge branch \'feature/PIA-824'); }, check: (page) => ring(page, 'app-graph .scroller') },
  { name: 'focus-one-file', server: 'graph', dark: true, run: async (page) => { await repository(page, 'file-di-ogni-tipo', 'prove'); await files(page, 'Nuovo.java'); }, check: (page) => ring(page, 'app-changes app-file-list:last-of-type .scroller') },
  { name: 'focus-diff', server: 'graph', run: async (page) => { await repository(page, 'file-di-ogni-tipo', 'prove'); await files(page, 'larghe.ts'); }, check: (page) => ring(page, 'app-diff-view .scroller') },
  ...[['diff-whitespace', 'spazi.ts'], ['diff-line-endings', 'windows.txt'], ['diff-binary', 'logo.bin'], ['diff-too-large', 'enorme.csv'], ['diff-long-line', 'bundle.js']].map(([name, file]) => (
    { name, server: 'graph', dark: name === 'diff-whitespace', run: async (page) => { await repository(page, 'file-di-ogni-tipo', 'prove'); await files(page, file); } })),
  { name: 'graph-lanes', server: 'graph', run: async (page) => { await repository(page, 'molte-corsie', 'prove'); await page.until(() => document.querySelectorAll('app-graph .row').length > 20); } },
  { name: 'graph-lanes-dark', dark: true, server: 'graph', run: async (page) => { await repository(page, 'molte-corsie', 'prove'); await page.evaluate(() => { document.querySelector('app-graph .scroller').scrollTop = 1600; }); await page.until(() => document.querySelector('app-graph .scroller').scrollTop === 1600); } },
  { name: 'repository-empty', server: 'graph', run: async (page) => { await repository(page, 'appena-nato', 'prove'); } },
  { name: 'repository-shallow', server: 'graph', run: async (page) => { await repository(page, 'clone-parziale', 'prove'); await page.until(() => document.querySelector('app-graph .tail')); } },
  { name: 'repository-detached', run: async (page) => { await home(page); await page.click(row('script-locali')); await page.until(() => document.querySelector('app-graph .row') && document.querySelector('app-commit-detail h2')); } },
  { name: 'repository-loading', hold: '*/api/log*', dark: true, run: async (page) => { await home(page); await page.click(row('piattaforma-cache')); await page.until(() => document.querySelector('app-graph .waiting')); } },
  { name: 'repository-failed', block: '*/api/log*', run: async (page) => { await home(page); await page.click(row('piattaforma-cache')); await page.until(() => document.querySelector('app-graph [role=alert]')); } },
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
  { name: 'pull-preview', run: async (page) => { await overview(2)(page); await page.click('[data-action=pull]'); await page.until(() => document.querySelector('.dialog .fold')); await read(page); await page.click('.dialog .fold'); } },
  // Una riga scelta in una parte richiusa: lo dice il suo titolo.
  { name: 'pull-folded', run: async (page) => {
    await overview(2)(page);
    await page.click('[data-action=pull]');
    await page.until(() => document.querySelector('.dialog .fold'));
    await read(page);
    await page.click('.dialog .fold');
    await page.click('.dialog .idle li input');
    await page.click('.dialog .fold');
  } },
  { name: 'filter-tickets', run: filtered(2, 'PIA-7'), after: unfiltered },
  { name: 'filter-repositories-small', size: SMALL, dark: true, run: filtered(1, 'modulo'), after: unfiltered },
  { name: 'shortcuts', run: async (page) => { await overview(2)(page); await page.click('button[aria-label="Scorciatoie da tastiera"]'); await page.until(() => document.querySelector('.dialog dl')); } },
  { name: 'shortcuts-dark', size: SMALL, dark: true, run: async (page) => { await overview(2)(page); await page.click('button[aria-label="Scorciatoie da tastiera"]'); await page.until(() => document.querySelector('.dialog dl')); } },
  { name: 'loading', hold: '*/api/repos*', run: (page) => page.until(() => document.querySelector('#repositories .bone')) },
  { name: 'start-failed', block: '*/api/workspaces*', run: (page) => page.until(() => document.querySelector('.message .button')) },
  { name: 'many-tabs-small', size: SMALL, run: async (page) => { await home(page); for (const name of TABS) await page.click(row(name)); await page.click('[role=tab][aria-label^="piattaforma-jdbc"]'); await settled(page); } },
  { name: 'settings-light', run: async (page) => { await main(page); await page.click('button[aria-label="Impostazioni del workspace"]'); await page.until(() => document.querySelector('.dialog')); } },
  { name: 'settings-dark', dark: true, run: async (page) => { await main(page); await page.click('button[aria-label="Impostazioni del workspace"]'); await page.until(() => document.querySelector('.dialog')); } },
  // In fondo all'elenco: i repository che stanno altrove, uno da salvare e uno rifiutato.
  ...[false, true].map((dark) => ({ name: dark ? 'settings-elsewhere-dark-small' : 'settings-elsewhere', dark, size: dark ? SMALL : undefined, run: async (page, { projects }) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.until(() => document.querySelector('.dialog .repos'));
    for (const path of [`${projects}/gestionale/gestionale-1`, 'progetti/altro']) {
      await page.type('input[name=repository]', path);
      await page.press('Enter', 13);
      await page.until((bad) => document.querySelector(bad ? '.repositories > .error' : '.added li'), path === 'progetti/altro');
    }
    await page.evaluate(() => document.querySelector('.added').scrollIntoView({ block: 'center' }));
  }, after: async (page) => { await page.click('.dialog-foot .button:not(.primary, .quiet)'); await page.click('.dialog .strip .button'); } })),
  { name: 'settings-remove', run: async (page) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.click('.dialog-foot .remove');
    await page.until(() => document.querySelector('app-confirm'));
  } },
  { name: 'settings-errors-small', size: SMALL, run: async (page) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.type('input[name=name]', '');
    await page.type('input[name=ticketPattern]', '[');
    await page.click('input[name=autoFetch]');
    await page.click('.dialog-foot .primary');
    await page.until(() => document.querySelectorAll('.dialog .error').length === 2);
    await page.click('.dialog-foot .button:not(.primary, .quiet)');
  } },
  { name: 'settings-saving', run: async (page) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.type('input[name=name]', 'Piattaforma nuova');
    await page.hold('*/api/workspaces');
    await page.click('.dialog-foot .primary');
    await page.until(() => document.querySelector('.dialog-foot [aria-busy=true]'));
  } },
  { name: 'settings-path-keyboard', dark: true, run: async (page) => {
    await main(page);
    await page.click('button[aria-label="Impostazioni del workspace"]');
    await page.until(() => document.querySelector('.repos'));
    await page.evaluate(() => document.querySelector('.repos button[data-move=down]').focus());
    await page.press('Tab', 9);
    await page.until(() => document.querySelector('.hint'));
  } },
  { name: 'drag-tab', hover: true, run: async (page) => { await main(page); await page.drag('.scroller .tab.active', -150); } },
  { name: 'drag-workspace', hover: true, dark: true, run: async (page) => { await main(page); await page.drag('[id="ws-gestionale"]', 90); } },
  { name: 'updated', script: () => {
    sessionStorage.setItem('gitworkspaces-reloaded', 'demo');
    document.addEventListener('DOMContentLoaded', () => { document.querySelector('meta[name=gitworkspaces-build]').content = 'vecchia'; });
  }, run: async (page) => { await main(page); await page.until(() => document.querySelector('.news')); } },
  { name: 'add-workspace-long-small', size: SMALL, dark: true, run: async (page, server) => {
    await home(page);
    await page.evaluate(renameWorkspace, 'gestionale', 'Gestionale con un nome davvero molto lungo, scelto da chi non ama le abbreviazioni');
    await page.until(() => document.querySelector('#ws-gestionale')?.textContent.includes('molto lungo'));
    await page.click('button[aria-label="Aggiungi workspace"]');
    await proposals(page, server);
  }, after: (page) => page.evaluate(renameWorkspace, 'gestionale', 'Gestionale') },
  { name: 'add-workspace', run: async (page, server) => { await main(page); await page.click('button[aria-label="Aggiungi workspace"]'); await proposals(page, server); } },
  { name: 'workspace-menu', size: SMALL, run: async (page) => {
    await home(page);
    await page.evaluate(extraWorkspaces, ['Portale clienti', 'Strumenti interni', 'Archivio']);
    await page.click('button[aria-label^="Altri workspace"]');
    await page.until(() => document.querySelector('.menu'));
  }, after: (page) => page.evaluate(extraWorkspaces, []) },
  { name: 'fetch-running', run: async (page) => { await overview(2)(page); await page.click('[data-action=fetch]'); await page.until(() => document.querySelectorAll('.dialog .ok').length > 15); } },
  { name: 'push-running', fresh: true, run: async (page) => { await push(page); await page.until(() => document.querySelectorAll('.dialog .ok').length > 3 && document.querySelector('.dialog .result.bad')); } },
  { name: 'push-results', fresh: true, run: pushed },
  // La pagina si ricarica durante il push: l'esito vero si ritrova nella barra in basso.
  { name: 'push-reloaded', fresh: true, run: async (page) => {
    await push(page);
    await page.until(() => document.querySelectorAll('.dialog .ok').length > 3);
    await page.reload();
    await page.until(() => /non riuscito/.test(document.querySelector('app-status-bar .run')?.textContent));
  } },
  // Come se il server fosse ripartito: dell'operazione non sa più nulla.
  { name: 'push-unknown', fresh: true, run: async (page) => {
    await push(page);
    await page.until(() => document.querySelectorAll('.dialog .ok').length > 3);
    await page.evaluate(() => { const key = 'gitworkspaces-runs'; sessionStorage.setItem(key, JSON.stringify(JSON.parse(sessionStorage.getItem(key)).map((run) => ({ ...run, job: 'dimenticato' })))); });
    await page.reload();
    await page.until(() => [...document.querySelectorAll('app-status-bar .run button')].some((b) => /esito non noto/.test(b.textContent)));
    await page.until(() => document.querySelector('[data-ticket]') && document.querySelector('[data-action=push]:enabled'));
    await page.click('app-status-bar .run + .run button');
    await page.until(() => document.querySelector('.dialog [data-row]'));
  } },
  // La finestra si chiude, il push continua e si vede nella barra in basso.
  { name: 'push-background', fresh: true, run: async (page) => {
    await push(page);
    await page.until(() => document.querySelectorAll('.dialog .ok').length > 3);
    await read(page);
    await page.click('.dialog button[aria-label="Chiudi la finestra"]');
    await page.until(() => document.querySelector('app-status-bar .run'));
  } },
  { name: 'first-run', server: 'first-run', run: (page) => page.until(() => document.querySelector('input[name=folder]')) },
  { name: 'first-run-searching', server: 'first-run', hold: '*/api/workspaces/propose', run: async (page, { projects }) => {
    await page.type('input[name=folder]', projects);
    await page.click('button[type=submit]');
    await page.until(() => document.querySelector('[type=submit][aria-busy=true]'));
  } },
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

const gone = (child) => child.exitCode !== null || child.signalCode !== null;

const within = (ms, what, promise) => {
  let timer;
  const late = new Promise((_, ko) => { timer = setTimeout(() => ko(new Error(`Nessuna risposta: ${what}`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

async function end(child) {
  if (gone(child)) return;
  const exit = new Promise((ok) => { child.once('exit', ok); });
  child.kill('SIGTERM');
  await within(STOP_MS, 'chiusura', exit).catch(() => { child.kill('SIGKILL'); return exit; });
}

async function startDemo(...args) {
  const child = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'demo.mjs'), '0', ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  let text = '';
  let wake = () => {};
  child.stdout.setEncoding('utf8').on('data', (chunk) => { text += chunk; wake(); });
  child.once('exit', () => wake());
  const search = async (pattern) => {
    for (;;) {
      const found = pattern.exec(text);
      if (found) return found;
      if (gone(child)) throw new Error(`La demo è finita prima del tempo:\n${text}`);
      await new Promise((ok) => { wake = ok; });
    }
  };
  const match = (pattern) => within(START_MS, 'demo', search(pattern)).catch(async (error) => { await end(child); throw error; });
  const address = /(http:\/\/127\.0\.0\.1:\d+)\/#c=\S+/;
  const origin = (await match(address))[1];
  return {
    origin,
    projects: (await match(/^Repository in (.+)$/m))[1],
    /** Il codice vale una volta sola: se ne chiede uno per ogni pagina. */
    async address() { text = ''; child.stdin.write('\n'); return (await match(address))[0]; },
    stop: () => end(child),
  };
}

async function startBrowser() {
  const profile = mkdtempSync(join(tmpdir(), 'gitworkspaces-shots-'));
  const child = spawn(browserPath(), [
    '--headless=new', '--force-device-scale-factor=2', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-breakpad', '--use-mock-keychain', '--password-store=basic', 'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Anche con un profilo a parte il browser usa le sue cartelle in quella personale; su macOS la indica CFFIXED_USER_HOME.
    env: { ...process.env, HOME: profile, CFFIXED_USER_HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile },
  });
  const stop = async () => {
    await end(child);
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const giveUp = async (error) => { await stop(); throw error; };
  const url = await within(START_MS, 'browser', new Promise((ok, ko) => {
    let text = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { text += chunk; const found = /ws:\/\/\S+/.exec(text); if (found) ok(found[0]); });
    child.once('error', ko);
    child.once('exit', () => ko(new Error(`Il browser non è partito:\n${text}`)));
  })).catch(giveUp);
  const socket = new WebSocket(url);
  await within(ANSWER_MS, 'browser', new Promise((ok, ko) => { socket.onopen = ok; socket.onerror = () => ko(new Error('Il browser rifiuta il collegamento')); })).catch(giveUp);
  const waiting = new Map();
  const listeners = new Map();
  let last = 0;
  socket.onmessage = ({ data }) => {
    const { id, result, error, method, params, sessionId } = JSON.parse(data);
    if (method) { listeners.get(sessionId)?.(method, params); return; }
    const asked = waiting.get(id);
    waiting.delete(id);
    if (error) asked?.ko(new Error(error.message)); else asked?.ok(result);
  };
  socket.onclose = () => { for (const { ko } of waiting.values()) ko(new Error('Il browser si è chiuso')); waiting.clear(); };
  return {
    send: (method, params = {}, sessionId) => within(ANSWER_MS, method, new Promise((ok, ko) => {
      waiting.set(++last, { ok, ko });
      socket.send(JSON.stringify({ id: last, method, params, sessionId }));
    })),
    listen: (session, listener) => listeners.set(session, listener),
    stop,
  };
}

async function openPage(browser, { guest, dark, hover, hold, block, script, size = LARGE }) {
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

  const holdBack = (pattern) => send('Fetch.enable', { patterns: [{ urlPattern: pattern }] });
  if (hold) await holdBack(hold);
  if (script) await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${script})()` });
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
    problems, evaluate, until, press, hold: holdBack,
    /** Ciò che è disegnato nel riquadro di un elemento, in PNG. */
    async clip(selector) {
      const { x, y, width, height } = await evaluate((s) => { const box = document.querySelector(s).getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height }; }, selector);
      return (await send('Page.captureScreenshot', { format: 'png', clip: { x, y, width, height, scale: 1 } })).data;
    },
    goto: (url) => send('Page.navigate', { url }),
    has: (selector) => evaluate((s) => document.querySelector(s) !== null, selector),
    reload: () => send('Page.reload'),
    async hover(selector) { await mouse('mouseMoved', await point(selector)); },
    async click(selector, { shift = false } = {}) {
      const at = await point(selector);
      await mouse('mouseMoved', at);
      for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, at, { button: 'left', clickCount: 1, modifiers: shift ? 8 : 0 });
      await evaluate(() => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok))));
    },
    /** Lo prende e lo sposta di lato, senza lasciarlo. */
    async drag(selector, by) {
      const from = await point(selector);
      await mouse('mouseMoved', from);
      await mouse('mousePressed', from, { button: 'left', clickCount: 1 });
      for (let step = 1; step <= 10; step++) await mouse('mouseMoved', { x: from.x + (by * step) / 10, y: from.y }, { button: 'left', buttons: 1 });
      await until(() => document.querySelector('.cdk-drag-preview'));
    },
    async type(selector, text) {
      await until((s) => document.querySelector(s), selector);
      await evaluate((s) => { const field = document.querySelector(s); field.focus(); field.select(); }, selector);
      if (text) await send('Input.insertText', { text });
      else await press('Delete', 46);
    },
    async save(file) {
      if (!hover) await mouse('mouseMoved', { x: size.width / 2, y: size.height - 2 });
      // Le transizioni brevi finiscono prima dello scatto; ciò che è in corso si muove senza fine.
      await evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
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
  for (const field of document.querySelectorAll('input:not([type=checkbox], [type=radio]), textarea:placeholder-shown')) check(field, field.value ? getComputedStyle(field).color : getComputedStyle(field, '::placeholder').color, field.value || field.placeholder);
  return [...found.values()];
}

/** Nella pagina: pulsanti e campi che escono dalla finestra o dal loro contenitore senza che si possano raggiungere scorrendo. */
function outside() {
  return [...document.querySelectorAll('button, input:not(.unseen), kbd, app-badge')].filter((element) => {
    const { left, right, width } = element.getBoundingClientRect();
    return width > 0 && !element.closest('.scroller, .ruler, .unseen, [style*="-999em"]') && (left < -1 || right > innerWidth + 1);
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
const cleanup = () => Promise.allSettled([browser?.stop(), ...[...servers.values()].map((server) => server.stop())]);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, async () => { await cleanup(); process.exit(1); });
try {
  browser = await startBrowser();
  for (const scene of scenes) {
    const kind = scene.server ?? 'demo';
    if (scene.fresh && servers.has(kind)) { await servers.get(kind).stop(); servers.delete(kind); }
    if (!servers.has(kind)) servers.set(kind, await startDemo(...(kind === 'demo' ? [] : [`--${kind}`])));
    const server = servers.get(kind);
    const page = await openPage(browser, scene);
    await page.goto(scene.guest ? server.origin : await server.address());
    await within(SCENE_MS, `scena ${scene.name}`, scene.run(page, server));
    if (scene.check) page.problems.push(...await scene.check(page));
    await page.save(join(folder, `${scene.name}.png`));
    await scene.after?.(page);
    await page.close();
    // Con il server fermo o le richieste rifiutate gli errori di rete nella console sono quelli attesi.
    const problems = page.problems.filter((text) => !((scene.stop || scene.block) && text.includes('ERR_')));
    console.log(`${scene.name}.png${problems.map((text) => `\n  ${text}`).join('')}`);
    failed ||= problems.length > 0;
  }
} catch (error) {
  console.error(error);
  failed = true;
} finally {
  await cleanup();
}
// Esce anche se qualcosa è rimasto aperto.
process.exit(failed ? 1 : 0);
