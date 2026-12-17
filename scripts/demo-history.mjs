// Repository con una storia costruita a tavolino per la demo: rami paralleli, merge, autori e date diverse. Usa git fast-import, quindi anche
// ventimila commit si creano in pochi secondi. base.git(cartella, ...argomenti) esegue git nell'ambiente isolato della demo.
import { execFileSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MINUTES = 60;
const HOURS = 60 * MINUTES;
const DAYS = 24 * HOURS;
const PEOPLE = {
  GL: 'Giulia Leone <giulia.leone@example.com>', MR: 'Marco Riva <marco.riva@example.com>', AB: 'Andrea Bruni <andrea.bruni@example.com>',
  SC: 'Sara Conti <sara.conti@example.com>', LF: 'Luca Ferri <luca.ferri@example.com>', EN: 'Elena Neri <elena.neri@example.com>',
};

/** Raccoglie i commit e li scrive tutti insieme. ago: secondi fa; from: commit su cui si appoggia; merge: altri genitori; files: percorso -> testo, null per eliminare. */
class History {
  now = Math.floor(Date.now() / 1000);
  parts = [];
  marks = 0;
  refs = new Map();
  known = new Map();

  /** I file che un ramo ha aggiunto da quando si è staccato: fast-import non unisce nulla da solo. */
  merged(tip, base) {
    const main = new Set();
    for (let mark = base, steps = 0; mark && steps < 400; mark = this.known.get(mark).from, steps++) main.add(mark);
    const found = [];
    for (let mark = tip; mark && !main.has(mark); mark = this.known.get(mark).from) found.unshift(this.known.get(mark).files);
    return Object.assign({}, ...found);
  }

  commit(message, { ago, who = 'GL', by = who, from = this.marks || null, merge = [], files = {} }) {
    const mark = ++this.marks;
    files = Object.assign({}, ...merge.map((tip) => this.merged(tip, from)), files);
    this.known.set(mark, { from, files });
    const line = (role, name, at) => `${role} ${PEOPLE[name]} ${at} +0100\n`;
    const at = this.now - Math.round(ago);
    this.parts.push(`commit refs/fabbrica/${mark === 1 ? 'inizio' : 'resto'}\nmark :${mark}\n${line('author', who, at)}${line('committer', by, at + (by === who ? 0 : 20 * MINUTES))}data ${Buffer.byteLength(message)}\n${message}\n`);
    if (from) this.parts.push(`from :${from}\n`);
    for (const other of merge) this.parts.push(`merge :${other}\n`);
    for (const [path, text] of Object.entries(files)) {
      this.parts.push(text === null ? `D ${path}\n` : `M ${path.endsWith('.sh') ? 100755 : 100644} inline ${path}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
    }
    this.parts.push('\n');
    return mark;
  }

  ref(name, mark) { this.refs.set(name, mark); return mark; }

  write(dir) {
    for (const [name, mark] of this.refs) this.parts.push(`reset ${name}\nfrom :${mark}\n\n`);
    for (const name of ['inizio', 'resto']) this.parts.push(`reset refs/fabbrica/${name}\nfrom ${'0'.repeat(40)}\n\n`);
    execFileSync('git', ['fast-import', '--quiet', '--force'], { cwd: dir, input: this.parts.join(''), stdio: ['pipe', 'ignore', 'inherit'], maxBuffer: 1 << 30 });
  }
}

function start(base, path) {
  const dir = join(base.projects, path);
  mkdirSync(dir, { recursive: true });
  base.git(dir, 'init', '-q', '--initial-branch', 'develop');
  return dir;
}

/** Il remoto è una cartella qui accanto; refs: quelli che ha già, con il commit a cui sono fermi. */
function remote(base, dir, name, refs) {
  const bare = join(base.remotes, `${name}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  base.git(base.remotes, 'init', '-q', '--bare', '--initial-branch', 'develop', bare);
  base.git(dir, 'remote', 'add', 'origin', bare);
  base.git(dir, 'push', '-q', 'origin', ...refs.map(([from, to]) => `${from}:refs/heads/${to}`));
  base.git(dir, 'fetch', '-q');
  base.git(dir, 'remote', 'set-head', 'origin', 'develop');
  // Come gli altri repository della demo.
  const fetched = new Date(Date.now() - 4 * MINUTES * 1000);
  utimesSync(join(dir, '.git', 'FETCH_HEAD'), fetched, fetched);
}

const seeded = (seed) => (max) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % max; };

const CACHE_BEFORE = `package it.piattaforma.cache;

import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Supplier;

/**
 * Cache condivisa tra le transazioni.
 * I valori restano finché qualcuno non li toglie.
 */
public final class TransactionCache implements AutoCloseable {

    private static final int MAX_SIZE = 10_000;

    private final Map<Key<?>, Object> shared = new ConcurrentHashMap<>();
    private final CacheOptions options;

    public TransactionCache(CacheOptions options) {
        this.options = Objects.requireNonNull(options, "options");
    }

    /** Valore in cache, se c'è. */
    @SuppressWarnings("unchecked")
    public <T> T peek(Key<T> key) {
        return (T) shared.get(key);
    }

    public int size() {
        return shared.size();
    }

    /**
     * Restituisce il valore in cache; se manca lo calcola.
     *
     * @param key chiave tipizzata
     * @param loader come si calcola il valore
     */
    @SuppressWarnings("unchecked")
    public <T> T get(Key<T> key, Supplier<T> loader) {
        return (T) shared.computeIfAbsent(key, k -> loader.get());
    }

    public void evict(Key<?> key) {
        shared.remove(key);
    }

    @Override
    public void close() {
        shared.clear();
    }
}
`;
const CACHE_AFTER = CACHE_BEFORE.replace(`        return (T) shared.computeIfAbsent(key, k -> loader.get());
`, `        var tx = TransactionContext.current();
        if (tx.isActive()) {
            return (T) tx.cache().computeIfAbsent(key, k -> loader.get());
        }
        if (shared.size() >= MAX_SIZE) evictOldest(options.batch());
        return (T) shared.computeIfAbsent(key, k -> loader.get());
`).replace('I valori restano finché qualcuno non li toglie.', 'I valori letti dentro una transazione restano privati fino al commit.');
const OPTIONS = (limit, extra = '') => `package it.piattaforma.cache;

import java.time.Duration;

/** Opzioni di una cache. */
public record CacheOptions(String prefix, int maxSize, Duration ttl) {

    public static CacheOptions defaults() {
        return new CacheOptions("app", ${limit}, Duration.ofMinutes(10));
    }
${extra}}
`;
const CONTEXT = `package it.piattaforma.tx;

/** Transazione del thread corrente. */
public final class TransactionContext {

    private static final ThreadLocal<TransactionContext> CURRENT = ThreadLocal.withInitial(TransactionContext::new);
    private boolean active;

    public static TransactionContext current() {
        return CURRENT.get();
    }

    public boolean isActive() {
        return active;
    }
}
`;
const LEGACY = 'package it.piattaforma.cache;\n\n/** Sostituita da TransactionCache. */\n@Deprecated\nclass LegacyCache {\n}\n';

/** Un commit che tocca un file per linguaggio, con modifiche credibili. */
const SOURCES = {
  'web/src/app/cache-panel.component.ts': [`import { Component, computed, signal } from '@angular/core';
import { CacheEntry } from './cache-entry';

/** Elenco delle voci in cache. */
@Component({ selector: 'app-cache-panel', templateUrl: './cache-panel.component.html' })
export class CachePanel {
  readonly entries = signal<CacheEntry[]>([]);
  readonly total = computed(() => this.entries().length);

  clear(): void {
    this.entries.set([]);
  }
}
`, `import { Component, computed, inject, signal } from '@angular/core';
import { CacheEntry } from './cache-entry';
import { CacheApi } from './cache-api';

/** Elenco delle voci in cache, con quelle scadute in fondo. */
@Component({ selector: 'app-cache-panel', templateUrl: './cache-panel.component.html' })
export class CachePanel {
  private readonly api = inject(CacheApi);
  readonly entries = signal<readonly CacheEntry[]>([]);
  readonly total = computed(() => this.entries().length);
  readonly label = computed(() => \`\${this.total()} voci, \${this.expired()} scadute\`);

  async clear(): Promise<void> {
    await this.api.delete('/cache');
    this.entries.set([]);
  }

  private expired(): number {
    return this.entries().filter((entry) => entry.expires < Date.now()).length;
  }
}
`],
  'web/src/app/cache-panel.component.html': [`<section class="panel">
  <h2>Cache</h2>
  <p>Voci: {{ total() }}</p>
  <button type="button" (click)="clear()">Svuota</button>
</section>
`, `<section class="panel" aria-labelledby="cache-title">
  <h2 id="cache-title">Cache</h2>
  <p>{{ label() }}</p>
  <!-- L'elenco può essere lungo -->
  <ul>
    @for (entry of entries(); track entry.key) {
      <li [class.expired]="entry.expired">{{ entry.key }}</li>
    }
  </ul>
  <button type="button" class="danger" (click)="clear()">Svuota</button>
</section>
`],
  'web/src/app/cache-panel.component.css': [`.panel { padding: 12px; }
.panel h2 { font-size: 14px; }
`, `.panel { padding: 12px 16px; border-radius: 8px; }
.panel h2 { font-size: 14px; }
/* Una voce scaduta si legge ancora */
li.expired { color: var(--muted, #5a6577); text-decoration: line-through; }
@media (max-width: 600px) { .panel { padding: 8px; } }
`],
  'config/cache.json': ['{\n  "name": "piattaforma",\n  "ttl": 600,\n  "metrics": false\n}\n', '{\n  "name": "piattaforma",\n  "ttl": 900,\n  "metrics": true,\n  "regions": ["listini", "clienti"]\n}\n'],
  'db/V12__cache.sql': [`create table cache_entry (
  id bigint primary key,
  name varchar(200) not null
);
`, `create table cache_entry (
  id bigint primary key,
  name varchar(400) not null,
  expires_at timestamp default now()
);
-- Le voci scadute si cercano per data
create index cache_entry_expires on cache_entry (expires_at) where expires_at is not null;
select name, count(*) from cache_entry group by name having count(*) > 1;
`],
  'pom.xml': [`<project>
  <artifactId>piattaforma-cache</artifactId>
  <version>2.3.0</version>
</project>
`, `<project>
  <artifactId>piattaforma-cache</artifactId>
  <version>2.4.0</version>
  <dependencies>
    <dependency><groupId>com.zaxxer</groupId><artifactId>HikariCP</artifactId><version>6.3.0</version></dependency>
  </dependencies>
</project>
`],
  'config/application.yml': ['cache:\n  enabled: false\n', 'cache:\n  enabled: true\n  # secondi\n  ttl: 900\n  regions: [listini, clienti]\n'],
  'config/cache.properties': ['cache.name=piattaforma\n', '# Valori predefiniti\ncache.name=piattaforma\ncache.ttl=900\n'],
  'scripts/avvio.sh': ['#!/bin/sh\nexec java -jar app.jar\n', '#!/bin/sh\nset -eu\nif [ -z "${CACHE_TTL:-}" ]; then\n  echo "CACHE_TTL non indicato: uso 900" >&2\nfi\nexec java -Dcache.ttl="${CACHE_TTL:-900}" -jar app.jar\n'],
};

const TOPICS = ['timeout configurabile', 'metriche del pool', 'chiavi tipizzate', 'log strutturati', 'scadenza delle voci', 'avvio più rapido', 'messaggi tradotti', 'permessi per ruolo', 'anteprime', 'indici mancanti', 'ricerca per codice', 'esportazione'];
const VERBS = ['feat', 'fix', 'test', 'refactor', 'docs', 'chore'];

/** La storia della bozza approvata, più qualche settimana di lavoro precedente: rami paralleli, merge, un merge di tre rami, tag. */
export function richRepository(base, path) {
  const dir = start(base, path);
  const java = 'src/main/java/it/piattaforma';
  const h = new History();
  const random = seeded(11);
  const people = Object.keys(PEOPLE);
  const first = h.commit('chore: primo commit', { ago: 75 * DAYS, who: 'MR', files: {
    'README.md': '# Piattaforma cache\n', [`${java}/cache/TransactionCache.java`]: CACHE_BEFORE, [`${java}/cache/CacheOptions.java`]: OPTIONS(1000),
    [`${java}/tx/TransactionContext.java`]: CONTEXT, [`${java}/cache/LegacyCache.java`]: LEGACY, 'lib/logo.png': Buffer.from([1, 2, 3]).toString('latin1'),
    ...Object.fromEntries(Object.entries(SOURCES).map(([file, [before]]) => [file, before])),
  } });
  let develop = first;
  const open = [];
  for (let day = 73; day > 4; day -= 0.9) {
    const ago = day * DAYS - random(6) * HOURS;
    const who = people[random(people.length)];
    if (open.length < 3 && random(3) > 0) {
      const topic = TOPICS[random(TOPICS.length)];
      open.push({ name: `feature/PIA-${600 + h.marks}-${topic.replaceAll('ù', 'u').replaceAll(' ', '-')}`, topic, tip: develop, who, left: 1 + random(4) });
    }
    for (const branch of open) {
      if (branch.left <= 0 || random(4) === 0) continue;
      const n = h.marks;
      branch.tip = h.commit(`${VERBS[random(6)]}: ${branch.topic}, passo ${branch.left}`, { ago: ago + random(5) * HOURS, who: branch.who, from: branch.tip, files: { [`src/main/resources/nota-${n}.txt`]: `${branch.topic}\n` } });
      branch.left--;
    }
    const done = open.filter((b) => b.left <= 0);
    if (done.length) {
      const branch = done[0];
      open.splice(open.indexOf(branch), 1);
      develop = h.commit(`Merge branch '${branch.name}' in develop`, { ago: ago - 1 * HOURS, who, from: develop, merge: [branch.tip] });
    } else if (random(3) === 0) {
      develop = h.commit(`${VERBS[random(6)]}: ${TOPICS[random(TOPICS.length)]}`, { ago: ago - 2 * HOURS, who, from: develop, files: { [`docs/nota-${h.marks}.md`]: `# Nota ${h.marks}\n` } });
    }
    if (Math.abs(day - 36.1) < 0.4) h.ref('refs/tags/v2.3.0', develop);
  }
  // Due rami indipendenti uniti insieme.
  const parts = ['immagini', 'tabelle', 'allegati'].map((name, n) => h.commit(`feat: anteprime di ${name}`, { ago: (3.9 - n * 0.1) * DAYS, who: people[n], from: develop, files: { [`src/main/resources/anteprime-${name}.txt`]: `${name}\n` } }));
  develop = h.commit('Merge branches \'anteprime-immagini\', \'anteprime-tabelle\' e \'anteprime-allegati\' in develop', { ago: 3.4 * DAYS, who: 'EN', from: develop, merge: parts });
  develop = h.commit('feat: pannello delle cache nell\'applicazione\n\nMostra le voci con la loro scadenza e permette di svuotare la cache.\nLa configurazione passa a 15 minuti in tutti gli ambienti.\n\nRefs: PIA-698', {
    ago: 3 * DAYS, who: 'SC', by: 'MR', from: develop, files: Object.fromEntries(Object.entries(SOURCES).map(([file, [, after]]) => [file, after])) });
  develop = h.commit('chore: versione 2.4.0', { ago: 2.6 * DAYS, who: 'MR', from: develop, files: { VERSION: '2.4.0\n' } });
  const soglie = h.commit('test: soglie delle metriche', { ago: 2.5 * DAYS, who: 'SC', from: develop, files: { 'src/test/java/SoglieTest.java': 'class SoglieTest {\n}\n' } });
  const jmx = h.commit('feat: metriche del pool esposte via JMX', { ago: 2.2 * DAYS, who: 'SC', from: soglie, files: { [`${java}/pool/PoolMetrics.java`]: 'package it.piattaforma.pool;\n\npublic interface PoolMetrics {\n    int active();\n}\n' } });
  develop = h.ref('refs/tags/v2.4.0', h.commit('Merge branch \'feature/PIA-681-metriche\' in develop', { ago: 2.1 * DAYS, who: 'SC', from: develop, merge: [jmx] }));
  develop = h.commit('fix: chiusura delle connessioni in errore', { ago: 1.4 * DAYS, who: 'MR', from: develop, files: { [`${java}/pool/Connections.java`]: 'package it.piattaforma.pool;\n' } });
  const prefix = h.commit('feat: CacheManager accetta un prefisso', { ago: 1.2 * DAYS, who: 'GL', from: develop, files: { [`${java}/cache/CacheManager.java`]: 'package it.piattaforma.cache;\n\npublic class CacheManager {\n    private final String prefix = "app";\n}\n' } });
  const guide = h.commit('docs: guida alla configurazione del pool', { ago: 1.1 * DAYS, who: 'SC', from: develop, files: { 'docs/pool.md': '# Pool\n' } });
  const hikari = h.commit('chore: aggiorna Hikari alla 6.3', { ago: 3.6 * HOURS, who: 'AB', from: guide, files: { 'docs/hikari.md': '# Hikari 6.3\n' } });
  const timeout = h.commit('fix: timeout configurabile per data source', { ago: 3.1 * HOURS, who: 'AB', from: hikari, files: { [`${java}/pool/Timeouts.java`]: 'package it.piattaforma.pool;\n' } });
  develop = h.commit('Merge branch \'feature/PIA-699-timeout\' in develop', { ago: 2.2 * HOURS, who: 'AB', from: guide, merge: [timeout] });
  const typed = h.commit('refactor: chiavi di cache tipizzate', { ago: 1.3 * HOURS, who: 'MR', from: prefix, files: { [`${java}/cache/Key.java`]: 'package it.piattaforma.cache;\n\npublic record Key<T>(String name, Class<T> type) {\n}\n' } });
  const rollback = h.commit('test: rollback non lascia valori in cache', { ago: 12 * MINUTES, who: 'GL', from: typed, files: { 'src/test/java/RollbackTest.java': 'class RollbackTest {\n}\n' } });
  const top = h.commit('feat: la cache segue la transazione corrente\n\nI valori letti dentro una transazione restano privati fino al commit.', { ago: 20, who: 'GL', from: rollback, files: { 'CHANGELOG.md': '- La cache segue la transazione corrente\n' } });
  const feature = 'feature/PIA-702-cache';
  h.ref('refs/heads/develop', develop);
  h.ref(`refs/heads/${feature}`, top);
  h.ref('refs/heads/origine', typed);
  // I rami rimasti aperti sono di ticket che la demo ha già: nella panoramica non compaiono schede in più.
  const left = [['feature/PIA-731-anteprime', open[0]], ['feature/PIA-650-traduzioni', open[1]]].filter(([, branch]) => branch);
  for (const [name, branch] of left) h.ref(`refs/heads/${name}`, branch.tip);
  h.write(dir);
  remote(base, dir, path.replaceAll('/', '-'), [['refs/heads/develop', 'develop'], ['refs/heads/origine', feature], ...left.map(([name]) => [`refs/heads/${name}`, name])]);
  base.git(dir, 'branch', '-q', '-D', 'origine');
  base.git(dir, 'branch', '-q', '--set-upstream-to=origin/develop', 'develop');
  base.git(dir, 'branch', '-q', `--set-upstream-to=origin/${feature}`, feature);
  for (const [name] of left) base.git(dir, 'branch', '-q', `--set-upstream-to=origin/${name}`, name);
  base.git(dir, 'switch', '-q', feature);

  const write = (file, text) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
  write(`${java}/tx/TransactionContext.java`, CONTEXT.replace('    private boolean active;\n', '    private final Map<Key<?>, Object> cache = new HashMap<>();\n    private boolean active;\n').replace('package it.piattaforma.tx;\n', 'package it.piattaforma.tx;\n\nimport it.piattaforma.cache.Key;\nimport java.util.HashMap;\nimport java.util.Map;\n'));
  base.git(dir, 'rm', '-q', `${java}/cache/LegacyCache.java`);
  base.git(dir, 'add', '-A');
  write(`${java}/cache/TransactionCache.java`, CACHE_AFTER);
  write(`${java}/cache/CacheOptions.java`, OPTIONS(5000, '\n    public int batch() {\n        return Math.max(1, maxSize / 100);\n    }\n'));
  write('docs/cache-transazioni.md', '# Cache e transazioni\n\nDentro una transazione i valori restano privati fino al commit.  \nDopo il commit li vedono tutti.\n');
}

/** Moltissimi rami aperti insieme, etichette numerose sullo stesso commit e nomi lunghi. */
export function wideRepository(base, path) {
  const dir = start(base, path);
  const h = new History();
  const random = seeded(5);
  const people = Object.keys(PEOPLE);
  let develop = h.commit('chore: primo commit', { ago: 40 * DAYS, who: 'MR', files: { 'README.md': '# Molte corsie\n' } });
  const branches = Array.from({ length: 30 }, (_, n) => ({ tip: develop, name: `feature/PIA-${800 + n}-ramo-aperto-${n + 1}` }));
  for (let step = 0; step < 260; step++) {
    const ago = (39 - step * 0.149) * DAYS;
    const branch = branches[random(step < 60 ? 4 : branches.length)];
    const who = people[random(people.length)];
    if (step > 60 && random(7) === 0) develop = h.commit(`Merge branch '${branch.name}' in develop`, { ago, who, from: develop, merge: [branch.tip] });
    else if (random(5) === 0) branch.tip = h.commit('Merge branch \'develop\' nel ramo', { ago, who, from: branch.tip, merge: [develop] });
    else branch.tip = h.commit(`${VERBS[random(6)]}: ${TOPICS[random(TOPICS.length)]}`, { ago, who, from: branch.tip, files: { [`src/ramo-${branches.indexOf(branch)}.txt`]: `passo ${step}\n` } });
  }
  h.ref('refs/heads/develop', develop);
  for (const branch of branches) h.ref(`refs/heads/${branch.name}`, branch.tip);
  for (const name of ['rilascio/2.5', 'rilascio/2.5-candidato', 'rilascio/2.5-con-un-nome-molto-lungo']) h.ref(`refs/heads/${name}`, develop);
  for (const name of ['v2.5.0', 'v2.5.0-rc.1']) h.ref(`refs/tags/${name}`, develop);
  h.write(dir);
  remote(base, dir, path.replaceAll('/', '-'), [['refs/heads/develop', 'develop']]);
  base.git(dir, 'branch', '-q', '--set-upstream-to=origin/develop', 'develop');
  base.git(dir, 'reset', '-q', '--hard');
}

/** Una storia lunga, con qualche ramo alla volta. */
export function longRepository(base, path, count) {
  const dir = start(base, path);
  const h = new History();
  const random = seeded(3);
  const people = Object.keys(PEOPLE);
  let develop = h.commit('chore: primo commit', { ago: count * 2 * HOURS, files: { 'README.md': '# Storia lunga\n' } });
  const open = [];
  for (let left = count - 1; left > 0; left--) {
    const ago = left * 2 * HOURS;
    const who = people[random(people.length)];
    if (open.length < 6 && random(12) === 0) open.push({ tip: develop, left: 2 + random(12) });
    const branch = open[random(Math.max(1, open.length))];
    if (branch && branch.left > 0 && random(5) > 0) { branch.tip = h.commit(`${VERBS[random(6)]}: ${TOPICS[random(TOPICS.length)]} (${left})`, { ago, who, from: branch.tip, files: { [`src/${left % 97}.txt`]: `${left}\n` } }); branch.left--; }
    else if (branch && branch.left <= 0) { develop = h.commit(`Merge del ramo numero ${left} in develop`, { ago, who, from: develop, merge: [branch.tip] }); open.splice(open.indexOf(branch), 1); }
    else develop = h.commit(`${VERBS[random(6)]}: ${TOPICS[random(TOPICS.length)]} (${left})`, { ago, who, from: develop, files: { [`docs/${left % 89}.txt`]: `${left}\n` } });
    if (left % 1000 === 0) h.ref(`refs/tags/v${Math.ceil((count - left) / 1000)}.0`, develop);
  }
  h.ref('refs/heads/develop', develop);
  open.forEach((branch, n) => h.ref(`refs/heads/ramo-${n + 1}`, branch.tip));
  h.write(dir);
  base.git(dir, 'reset', '-q', '--hard');
}

const bigJava = (lines, changed) => [
  'package it.piattaforma.listini;', '', '/** Listino generato per provare i file lunghi. */', 'public final class Listino {',
  ...Array.from({ length: lines }, (_, n) => (n % 4 === 0 ? `  // Voce ${n}` : changed && n % 4 === 1 ? `  int v${n} = p(${n}, "b");` : `  int v${n} = p(${n});`)), '}', '',
].join('\n');

const wide = (changed) => Array.from({ length: 60 }, (_, n) => `const riga${n} = ${changed && n % 12 === 5 ? n + 100 : n}; // ${'testo che continua a destra '.repeat(n % 4 === 1 ? 12 : 2)}${n}`).join('\n');
// Caratteri più larghi di quanto si possa prevedere, e la riga più lunga è quella senza a capo finale.
const letters = (changed) => `${changed ? 'nuova' : 'vecchia'}\n${'\ufdfd\ufdfd \u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u5bb6\u65cf '.repeat(14)}${changed ? '2' : '1'}`;

/** File modificati di ogni tipo: lungo, troppo grande, binario, vuoto, rinominato, con righe lunghissime, con fine riga e spazi diversi. */
export function filesRepository(base, path) {
  const dir = start(base, path);
  const write = (file, content) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), content); };
  write('src/Listino.java', bigJava(9_000, false));
  write('src/Rinominato.java', bigJava(20, false));
  write('dati/logo.bin', Buffer.from([0, 1, 2, 3]));
  write('spazi.ts', 'const uno = 1;\nconst due = 2;\nconst tre = 3;');
  write('windows.txt', 'prima riga\r\nseconda riga\r\n');
  write('bundle.js', `var a=1;${'x();'.repeat(400)}\n`);
  write('larghe.ts', `${wide(false)}\n`);
  write('ideogrammi.txt', letters(false));
  base.git(dir, 'add', '-A');
  base.git(dir, '-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'File di ogni tipo');
  // Con --unified=3 le modifiche ogni quattro righe formano un blocco solo.
  write('src/Listino.java', bigJava(9_000, true));
  write('dati/enorme.csv', 'codice;descrizione;prezzo\n'.repeat(100_000));
  write('dati/logo.bin', Buffer.from([0, 1, 2, 4]));
  write('spazi.ts', 'const uno = 1;  \nconst due = 22;\nconst tre = 3;\n');
  write('windows.txt', 'prima riga\nseconda riga\n');
  write('larghe.ts', `${wide(true)}\n`);
  write('ideogrammi.txt', letters(true));
  write('vuoto.txt', '');
  write('bundle.js', `var a=2;${'x();'.repeat(400)}\n`);
  base.git(dir, 'mv', 'src/Rinominato.java', 'src/Nuovo.java');
}

/** Conosce solo gli ultimi commit di un altro repository. */
export function shallowRepository(base, path, source) {
  base.git(base.projects, 'clone', '-q', '--depth', '3', `file://${join(base.projects, source)}`, path);
}

export function emptyRepository(base, path) { start(base, path); }
