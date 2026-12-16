import { createLanes } from './lanes.js';

const ROW = 28, LANE = 14, MAX_LANES = 12, COLORS = 8;
const $ = (id) => document.getElementById(id);
// I testi arrivano dai repository: si inseriscono sempre come testo, mai come HTML.
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
};
const plural = (n, one, many) => `${n.toLocaleString('it')} ${n === 1 ? one : many}`;

const token = location.hash.slice(1) || sessionStorage.getItem('ramo-token') || '';
if (location.hash) {
  sessionStorage.setItem('ramo-token', token);
  history.replaceState(null, '', '/');
}
async function request(name, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) for (const v of [value].flat()) if (v != null) query.append(key, v);
  const response = await fetch(`/api/${name}?${query}`, { headers: { 'x-ramo-token': token } }).catch(() => {
    throw new Error('Ramo non risponde. Riavvialo dal terminale.');
  });
  if (response.status === 401) throw new Error('Apri Ramo dall’indirizzo completo mostrato nel terminale.');
  if (!response.ok) throw new Error((await response.json()).error);
  return response;
}
const get = async (...args) => (await request(...args)).json();

const relative = new Intl.RelativeTimeFormat('it', { numeric: 'auto', style: 'short' });
function ago(ms) {
  const s = (ms - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(s) >= size) return relative.format(Math.trunc(s / size), unit);
  }
  return 'adesso';
}
// Oltre la settimana la data esatta dice più di "mese scorso".
const shortDate = new Intl.DateTimeFormat('it', { day: '2-digit', month: '2-digit', year: '2-digit' });
const when = (ms) => (Date.now() - ms < 7 * 86400000 ? ago(ms) : shortDate.format(ms));

// --- Elenco dei repository

const FILTERS = {
  push: ['Da inviare', (s) => s.ahead > 0 || (s.branch !== '(detached)' && !s.upstream && s.lastCommit > 0)],
  dirty: ['Modificati', (s) => s.files.length > 0],
  stash: ['Con stash', (s) => s.stash > 0],
  op: ['In sospeso', (s) => s.operation],
};
let repos = [], states = new Map(), filter = null, selected = null, loading = 0;

const matches = (repo) => {
  const words = $('search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const state = states.get(repo.id);
  const text = `${repo.folder}/${repo.name} ${state?.branch ?? ''}`.toLowerCase();
  return words.every((w) => text.includes(w)) && (!filter || (state && !state.error && FILTERS[filter][1](state)));
};

function marks(s) {
  const box = el('span', { className: 'marks' });
  const add = (className, text, title) => box.append(el('span', { className, textContent: text, title }));
  if (!s) return box;
  if (s.error) add('op', 'errore', s.error);
  else {
    if (s.operation) add('op', s.operation, `${s.operation} non concluso`);
    if (s.files.length) add('dirty', `±${s.files.length}`, plural(s.files.length, 'file modificato', 'file modificati'));
    if (s.ahead) add('push', `↑${s.ahead}`, `${s.ahead} commit da inviare`);
    if (s.behind) add('', `↓${s.behind}`, `${s.behind} commit da ricevere, all’ultimo fetch`);
    if (s.stash) add('', `≡${s.stash}`, `${s.stash} stash`);
  }
  return box;
}

function drawRepos() {
  const shown = repos.filter(matches);
  const box = $('repos');
  const top = box.scrollTop;
  const ids = new Set(shown.map((r) => r.id));
  const nested = new Map();
  for (const r of shown) if (r.main && ids.has(r.main)) nested.set(r.main, [...(nested.get(r.main) ?? []), r]);
  const groups = Map.groupBy(shown.filter((r) => !(r.main && ids.has(r.main))), (r) => r.folder);
  box.replaceChildren(...[...groups].flatMap(([folder, list]) => [
    el('h3', { textContent: folder }),
    ...list.flatMap((r) => [repoButton(r), ...(nested.get(r.id) ?? []).map((w) => repoButton(w, true))]),
  ]));
  if (!shown.length && repos.length) box.append(el('h3', { textContent: 'Nessun repository corrisponde' }));
  box.scrollTop = top;

  const good = repos.map((r) => states.get(r.id)).filter((s) => s && !s.error);
  $('filters').replaceChildren(...Object.entries(FILTERS).map(([key, [label, test]]) => {
    const button = el('button', { type: 'button', textContent: `${label} ${good.filter(test).length}`, onclick: () => { filter = filter === key ? null : key; drawRepos(); } });
    button.setAttribute('aria-pressed', filter === key);
    return button;
  }));
}

function repoButton(repo, nested = false) {
  const s = states.get(repo.id);
  const button = el('button', { type: 'button', className: `repo${nested ? ' linked' : ''}`, title: repo.path, onclick: () => open(repo) },
    el('div', {}, el('span', { className: 'name', textContent: repo.name }), marks(s)),
    el('div', {}, el('span', { className: 'branch', textContent: `${repo.linked ? 'worktree · ' : ''}${s?.branch ?? (s ? '' : '…')}${s && !s.error && !s.upstream ? ' · solo locale' : ''}` })));
  button.setAttribute('aria-current', selected?.id === repo.id);
  return button;
}

async function loadRepos() {
  const turn = ++loading;
  const started = performance.now();
  $('reload').disabled = true;
  try {
    repos = await get('repos');
    states = new Map([...states].filter(([id]) => repos.some((r) => r.id === id)));
    drawRepos();
    $('summary').textContent = `Lettura di ${plural(repos.length, 'cartella', 'cartelle')}…`;
    if (!selected) $('notice').textContent = repos.length ? 'Scegli un repository per vederne il grafo.' : 'Nessun repository git in questa cartella. Avvia Ramo indicando la cartella che li contiene.';
    const reader = (await request('status')).body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '', pending = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done || turn !== loading) break;
      const lines = (rest + value).split('\n');
      rest = lines.pop();
      for (const line of lines) { const s = JSON.parse(line); states.set(s.id, s); }
      if (!pending) { pending = true; setTimeout(() => { pending = false; drawRepos(); }, 80); }
    }
    drawRepos();
    const worktrees = repos.filter((r) => r.linked).length;
    $('summary').textContent = `${plural(repos.length - worktrees, 'repository', 'repository')}, ${worktrees} worktree, letti in ${((performance.now() - started) / 1000).toLocaleString('it', { maximumFractionDigits: 1 })} s. Sola lettura: nessun fetch.`;
  } catch (error) {
    $('summary').textContent = error.message;
    if (!selected) $('notice').textContent = error.message;
  } finally {
    $('reload').disabled = false;
  }
}

// --- Grafo

let view = null; // { repo, ref, rows, place, more, busy, active }

async function open(repo) {
  selected = repo;
  drawRepos();
  $('head').hidden = false;
  document.querySelector('#title h2').textContent = repo.name;
  const s = states.get(repo.id);
  document.querySelector('#title p').textContent = [s?.branch, s?.upstream ? `segue ${s.upstream}` : 'solo locale', s?.fetched ? `ultimo fetch ${when(s.fetched)}` : null].filter(Boolean).join(' · ');
  $('scope').replaceChildren(el('option', { value: '', textContent: 'Tutti i branch' }));
  show(repo, null);
  try {
    const list = await get('refs', { repo: repo.id });
    if (selected !== repo) return;
    for (const [prefix, label] of [['refs/heads/', 'Branch locali'], ['refs/remotes/', 'Branch remoti'], ['refs/tags/', 'Tag']]) {
      const options = list.filter((r) => r.name.startsWith(prefix)).map((r) => el('option', { value: r.name, textContent: `${r.name.slice(prefix.length)}${r.track ? ` (${r.track.replace('ahead', '↑').replace('behind', '↓').replace('gone', 'remoto eliminato')})` : ''}` }));
      if (options.length) $('scope').append(el('optgroup', { label }, ...options));
    }
  } catch (error) { $('notice').hidden = false; $('notice').textContent = error.message; }
}

async function show(repo, ref) {
  const files = states.get(repo.id)?.files ?? [];
  view = { repo, ref, rows: [], place: createLanes(), loaded: 0, more: true, busy: false, active: -1 };
  if (!ref && files.length) view.rows.push({ work: files });
  $('details').hidden = true;
  $('graph').hidden = true;
  $('graph').scrollTop = 0;
  $('notice').hidden = false;
  $('notice').textContent = 'Lettura dei commit…';
  await more();
}

async function more() {
  const v = view;
  if (!v.more || v.busy) return;
  v.busy = true;
  try {
    const page = await get('log', { repo: v.repo.id, ref: v.ref, skip: v.loaded });
    if (v !== view) return;
    for (const commit of page.commits) v.rows.push({ commit, lane: v.place(commit) });
    v.loaded += page.commits.length;
    v.more = page.more;
    $('notice').hidden = v.rows.length > 0;
    $('notice').textContent = 'Questo repository non ha ancora commit.';
    $('graph').hidden = !v.rows.length;
    drawRows();
  } catch (error) {
    if (v !== view) return;
    v.more = false;
    $('notice').hidden = false;
    $('notice').textContent = error.message;
  } finally { v.busy = false; }
}

const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attributes) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  return node;
};
const x = (lane) => 14 + lane * LANE;
const stroke = (c) => `var(--c${c % COLORS})`;

function drawLane(lane, width) {
  const root = svg('svg', { width, height: ROW, 'aria-hidden': 'true' });
  const mid = ROW / 2;
  const line = (e, y1, y2) => {
    const [a, b] = [x(e.from), x(e.to)];
    const d = a === b ? `M${a} ${y1}V${y2}` : `M${a} ${y1}C${a} ${(y1 + y2) / 2} ${b} ${(y1 + y2) / 2} ${b} ${y2}`;
    const path = svg('path', { d, fill: 'none', 'stroke-width': 2 });
    path.style.stroke = stroke(e.color);
    root.append(path);
  };
  lane.top.forEach((e) => line(e, 0, mid));
  lane.bottom.forEach((e) => line(e, mid, ROW));
  const dot = svg('circle', { cx: x(lane.col), cy: mid, r: lane.merge ? 3.5 : 4.5, 'stroke-width': 2 });
  dot.style.stroke = stroke(lane.color);
  dot.style.fill = lane.merge ? 'var(--bg)' : stroke(lane.color);
  root.append(dot);
  return root;
}

function refChip(name) {
  const head = name.startsWith('HEAD -> ');
  const full = name.replace(/^HEAD -> |^tag: /, '');
  if (/^refs\/remotes\/[^/]+\/HEAD$/.test(full)) return null;
  const kind = head || full === 'HEAD' ? 'head' : full.startsWith('refs/heads/') ? 'local' : full.startsWith('refs/tags/') ? 'tag' : '';
  const label = full.replace(/^refs\/(heads|remotes|tags)\//, '');
  return el('span', { className: `ref ${kind}`, textContent: label, title: label });
}

function drawRows() {
  const { rows, active } = view;
  const graph = $('graph');
  $('rows').style.height = `${rows.length * ROW}px`;
  const first = Math.max(0, Math.floor(graph.scrollTop / ROW) - 8);
  const last = Math.min(rows.length, Math.ceil((graph.scrollTop + graph.clientHeight) / ROW) + 8);
  const visible = rows.slice(first, last);
  // La colonna del grafo è larga quanto serve alle righe visibili, fino a un massimo.
  const lanes = Math.max(1, ...visible.flatMap((r) => r.lane ? [r.lane.col, ...r.lane.top.map((e) => e.from), ...r.lane.bottom.map((e) => e.to)].map((n) => n + 1) : []));
  const width = Math.min(lanes, MAX_LANES) * LANE + 16;
  $('rows').replaceChildren(...visible.map((r, n) => {
    const i = first + n;
    const node = el('div', { className: `row${r.work ? ' work' : ''}`, id: `row-${i}`, onclick: () => activate(i) });
    node.style.top = `${i * ROW}px`;
    node.setAttribute('role', 'option');
    node.setAttribute('aria-selected', i === active);
    if (r.work) {
      node.append(svg('svg', { width, height: ROW }), el('span', { className: 'subject', textContent: `Modifiche non ancora in un commit: ${plural(r.work.length, 'file', 'file')}` }));
    } else {
      const c = r.commit;
      node.append(drawLane(r.lane, width),
        el('span', { className: 'subject' }, ...c.refs.map(refChip).filter(Boolean), c.subject || '(senza messaggio)'),
        el('span', { className: 'author', textContent: c.author, title: c.author }),
        el('span', { className: 'date', textContent: when(c.date * 1000), title: new Date(c.date * 1000).toLocaleString('it') }));
    }
    return node;
  }));
  if (active >= first && active < last) graph.setAttribute('aria-activedescendant', `row-${active}`);
  else graph.removeAttribute('aria-activedescendant');
  if (last > rows.length - 60) more();
}

async function activate(i) {
  const v = view;
  const row = v.rows[i];
  if (!row) return;
  v.active = i;
  const graph = $('graph');
  if (i * ROW < graph.scrollTop) graph.scrollTop = i * ROW;
  if ((i + 1) * ROW > graph.scrollTop + graph.clientHeight) graph.scrollTop = (i + 1) * ROW - graph.clientHeight;
  const box = $('details');
  box.hidden = false;
  box.scrollTop = 0;
  drawRows();
  if (row.work) {
    box.replaceChildren(el('h3', { textContent: 'Modifiche non ancora in un commit' }), el('p', { className: 'count', textContent: plural(row.work.length, 'file', 'file') }),
      ...row.work.map((f) => el('div', { className: 'file plain' }, el('b', { textContent: f.code.replaceAll('.', '·') }), f.path)));
    return;
  }
  const c = row.commit;
  const heading = el('h3', { textContent: c.subject });
  const meta = el('p', { className: 'meta' }, `${c.author}, ${new Date(c.date * 1000).toLocaleString('it', { dateStyle: 'medium', timeStyle: 'short' })} · `, el('code', { textContent: c.sha.slice(0, 10), title: c.sha }));
  box.replaceChildren(heading, meta);
  try {
    const info = await get('commit', { repo: v.repo.id, sha: c.sha });
    if (v !== view || v.active !== i) return;
    const body = info.body.split('\n').slice(1).join('\n').trim();
    box.append(...[body && el('p', { className: 'body', textContent: body }), el('p', { className: 'count', textContent: `${plural(info.files.length, 'file', 'file')}${c.parents.length > 1 ? ', rispetto al primo genitore' : ''}` }), ...info.files.map((f) => fileNode(v.repo, c.sha, f))].filter(Boolean));
  } catch (error) { if (v === view && v.active === i) box.append(el('p', { textContent: error.message })); }
}

function fileNode(repo, sha, file) {
  const node = el('details', { className: 'file' }, el('summary', {}, el('b', { textContent: file.code }), file.old ? `${file.old} → ${file.path}` : file.path));
  node.addEventListener('toggle', async () => {
    const pre = el('pre', { textContent: ' Lettura…' });
    node.append(pre);
    try {
      const { text, truncated } = await get('diff', { repo: repo.id, sha, path: [file.old, file.path].filter(Boolean) });
      const start = text.indexOf('\n@@');
      const lines = (start < 0 ? text : text.slice(start + 1)).split('\n');
      pre.replaceChildren(...lines.slice(0, 3000).map((line) => el('span', { className: { '+': 'add', '-': 'del', '@': 'hunk' }[line[0]] ?? '', textContent: line || ' ' })));
      if (truncated || lines.length > 3000) pre.append(el('span', { className: 'hunk', textContent: 'Diff troppo lungo: mostrata solo la prima parte.' }));
    } catch (error) { pre.textContent = error.message; }
  }, { once: true });
  return node;
}

let frame = 0;
const redraw = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => { if (view && !$('graph').hidden) drawRows(); }); };
$('graph').addEventListener('scroll', redraw);
new ResizeObserver(redraw).observe($('graph'));
$('graph').addEventListener('keydown', (event) => {
  const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 15, PageUp: -15 }[event.key];
  if (!step || !view) return;
  event.preventDefault();
  activate(Math.max(0, Math.min(view.rows.length - 1, view.active + step)));
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') $('details').hidden = true;
  if (event.key === '/' && !/INPUT|SELECT/.test(document.activeElement.tagName)) { event.preventDefault(); $('search').focus(); }
});
$('search').addEventListener('input', drawRepos);
$('scope').addEventListener('change', () => show(selected, $('scope').value || null));
$('reload').addEventListener('click', loadRepos);
loadRepos();
