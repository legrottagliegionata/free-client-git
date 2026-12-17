# GitWorkspaces, fase 1: piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** un client git locale in cui si lavora per workspace: stato di tutti i repository, vista per ticket, tab dei repository con grafo e commit, fetch, pull e push di gruppo, avvio con doppio clic su macOS.

**Architecture:** un server Node su `127.0.0.1` avvia il git dell'utente e offre API JSON; un'interfaccia Angular, compilata dentro lo stesso pacchetto, le usa. Letture, scritture, workspace e HTTP sono moduli separati. I tipi scambiati stanno in un solo file condiviso.

**Tech Stack:** TypeScript 6.0, Node 22+, Angular 22.3 con `@angular/cdk`, Vitest 5, esbuild, pnpm. Nessuna dipendenza a runtime nel pacchetto.

**Spec:** [2026-12-16-gitworkspaces-design.md](../specs/2026-12-16-gitworkspaces-design.md)

## Global Constraints

- Node `>=22.22.3`, git `>=2.36`. `dependencies` di `package.json` resta vuoto: tutto è compilato in `dist/`.
- `"private": true`, `"name": "gitworkspaces"`, `"bin": { "gitworkspaces": … }`. Non essendo pubblicato, nessuna istruzione deve suggerire `npx gitworkspaces` o `npm install gitworkspaces`: si installa dal file del pacchetto. Non si pubblica nulla.
- **Mai scrivere nei repository di lavoro.** I test usano solo repository temporanei; le prove manuali di scrittura solo copie. Sui repository veri sono ammesse le letture.
- git si avvia solo da `server/git/run.ts`, con argomenti in array e mai con una shell. I riferimenti si passano sempre completi (`refs/heads/…`).
- Letture: `GIT_OPTIONAL_LOCKS=0`, `-c core.fsmonitor=false -c log.showSignature=false`, per i diff anche `-c diff.autoRefreshIndex=false --no-ext-diff --no-textconv`.
- Push forzato mai su branch di integrazione, `develop`, `master`, `main`, né in gruppo.
- Testi dell'interfaccia in italiano, con accenti corretti; al posto di "develop" si mostra il vero nome del branch di integrazione.
- Testi provenienti dai repository inseriti solo come testo; `innerHTML` e `bypassSecurityTrust*` vietati.
- Il codice funziona su macOS, Windows e Linux; l'icona, in questa fase, solo su macOS.
- I commit di questo repository usano la firma GPG dell'utente: se si apre la richiesta della passphrase, la inserisce l'utente. La firma non si disattiva.
- `prototipo/` è il prototipo: si consulta, non si modifica e non entra nel pacchetto.

## Review Focus

1. **HEAD staccato:** si vede l'hash al posto del branch; pull e push sono disattivati con una spiegazione (Task 3, 7).
2. **Nomi di file insoliti** (spazi, accenti, `-` iniziale, a capo, `[a]`): stage e diff agiscono esattamente su quel file (Task 6).
3. **Repository spostato o eliminato mentre GitWorkspaces è aperto:** la sua riga mostra l'errore, le altre restano utilizzabili (Task 5).
4. **Repository senza commit o senza remoto:** si apre, si fa il primo commit, e il push spiega che manca il remoto (Task 3, 6, 7).
5. **Branch mosso da un altro strumento tra anteprima e conferma:** il push di quella riga si ferma senza inviare nulla (Task 8).

## Struttura dei file

| Percorso | Responsabilità |
|---|---|
| `shared/api.ts` | tipi scambiati tra server e interfaccia |
| `server/git/run.ts` | avvio di git, limite di processi, interruzione, errori |
| `server/git/read.ts` | stato, riferimenti, log, commit, diff |
| `server/git/branches.ts` | branch di integrazione, commit mancanti, stato dei branch |
| `server/git/write.ts`, `queue.ts` | operazioni su un repository, una alla volta |
| `server/git/{commit,branch-ops,sync}.ts` | stage e commit; creazione e cambio di branch; fetch, pull e push |
| `server/git/last-fetch.ts` | data dell'ultimo fetch riuscito |
| `server/workspace/{config,discover,tickets,group}.ts` | configurazione, scoperta, ticket, azioni di gruppo |
| `server/workspace/autofetch.ts` | fetch periodico |
| `server/http/{server,auth,routes}.ts` | HTTP, protezione, instradamento |
| `server/{watch,cli,launch,icon}.ts` | osservatore, comando, avvio del server, icona |
| `server/desktop.ts` | finestra del browser, avvisi e scelta di una cartella |
| `server/instance.ts` | un solo server: file di stato, richieste tra un avvio e l'altro |
| `server/lifetime.ts` | finestre aperte e spegnimento automatico |
| `web/src/app/` | Angular: `core/` (API e stato), `shell/`, `overview/`, `repo/` |
| `test/` | `fixtures.ts` e test del server, che passano dalle API dove possibile |

## Tipi condivisi (`shared/api.ts`, creato nel Task 1)

```ts
export type RepoId = string; // primi 16 caratteri esadecimali di sha256(percorso assoluto)

export interface Workspace {
  id: string; name: string; roots: string[]; excluded: string[]; extra: string[];
  order: string[]; favorites: string[];          // percorsi
  ticketPattern: string;                         // predefinito '[A-Z][A-Z0-9]+-\\d+'
  integration: Record<string, string>;           // percorso -> ref remoto completo
  done: Record<string, Record<string, string>>;  // percorso -> ref -> hash segnato "concluso"
  autoFetchMinutes: number | null;               // predefinito null
}
export interface RepoInfo {
  id: RepoId; name: string; folder: string; path: string;
  main: RepoId | null;                           // valorizzato per i worktree collegati
  favorite: boolean;
}
export interface FileChange { path: string; old?: string; index: string; worktree: string } // codici di porcelain v2, '.' = invariato
export type Pending = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | null;
export interface RepoStatus {
  id: RepoId; error?: string; head: string | null; branch: string | null; // branch null = HEAD staccato
  upstream: string | null; ahead: number; behind: number; otherAhead: number;
  files: FileChange[]; stash: number; pending: Pending; lastFetch: number | null; hasRemote: boolean;
  integration: string | null;
}
export type BranchState = 'new' | 'unpublished' | 'diverged' | 'ahead' | 'behind' | 'done' | 'check' | 'pushed';
export interface BranchInfo {
  ref: string; sha: string; upstream: string | null; gone: boolean; ahead: number; behind: number;
  missing: number | null; late: number | null;   // non in integrazione / commit di integrazione che mancano al branch
  state: BranchState; hint: string | null;       // hash trovato in integrazione, per lo stato 'check'
  worktree: string | null;                       // percorso in cui è aperto
}
export interface TicketBranch { repo: RepoId; remoteOnly: boolean; branch: BranchInfo }
export interface Ticket { code: string | null; closed: boolean; groups: { name: string; branches: TicketBranch[] }[] }
export interface Commit { sha: string; parents: string[]; author: string; date: number; refs: string[]; subject: string }
export interface DiffView { digest: string; binary: boolean; truncated: boolean; hunkable: boolean; // hunkable: i blocchi si possono mettere in stage uno a uno
  header: string; hunks: { header: string; lines: string[] }[] }
export interface Replaced { remoteSha: string; commits: Commit[]; integrated: boolean }

export type Operation =
  | { op: 'stage' | 'unstage'; paths: string[] }
  | { op: 'hunk'; path: string; staged: boolean; hunk: number; digest: string }
  | { op: 'commit'; message: string; amend: boolean }
  | { op: 'fetch' } | { op: 'pull' }
  | { op: 'push'; ref: string; sha: string }
  | { op: 'forcePush'; ref: string; sha: string; remoteSha: string }
  | { op: 'createBranch'; name: string; from: string }
  | { op: 'switch'; ref: string }
  | { op: 'mergetool' };
export type ErrorCode = 'locked' | 'stale' | 'rejected' | 'diverged' | 'protected' | 'dirty' | 'auth' | 'noRemote' | 'cancelled' | 'invalid' | 'failed';
export type JobLine =
  | { type: 'start'; job: string } | { type: 'output'; text: string }
  | { type: 'end'; ok: boolean; code?: ErrorCode; message: string };

export type GroupAction = 'fetch' | 'pull' | 'push';
export interface GroupTarget { repo: RepoId; ref: string | null; sha: string | null }
export interface GroupRow { target: GroupTarget; commits: number; selected: boolean; skip: string | null; warning: string | null }
export interface GroupResult { target: GroupTarget; ok: boolean; code?: ErrorCode; message: string }
export type ServerEvent = { type: 'changed'; repo: RepoId } | { type: 'workspaces' } | { type: 'alive' };
```

---

### Task 1: Base del progetto ed esecutore git

**Files:** Create `package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `shared/api.ts`, `server/git/run.ts`, `test/fixtures.ts`, `test/run.test.ts`

**Interfaces — Produces:**
- `git(cwd: string, args: string[], opts?: { mode?: 'read' | 'write'; input?: string; signal?: AbortSignal; onOutput?: (text: string) => void; timeoutMs?: number }): Promise<string>`. Predefiniti: `read`, 30 s in lettura, nessun limite in scrittura.
- `class GitError extends Error { code: ErrorCode; stderr: string }`
- `makeRepo(opts?: { remote?: boolean; branch?: string }): Promise<TestRepo>` con `TestRepo { path: string; remote: string | null; git(...args: string[]): string; write(file: string, text: string): void; commit(message: string, files?: Record<string, string>): string }`. Identità di prova, firma disattivata, configurazione globale dell'utente ignorata (`GIT_CONFIG_GLOBAL` su un file vuoto). I repository nascono sotto `os.tmpdir()`, con `GIT_CEILING_DIRECTORIES` impostato: un `git init` fallito non deve mai far scrivere i test nel repository del progetto.

- [ ] **Step 1:** `.gitignore` (`node_modules`, `dist`, `.angular`, `*.tgz`), `package.json` con gli script `build`, `test`, `typecheck`, `start`; installare le dipendenze di sviluppo. Il repository git e il branch di lavoro esistono già.
- [ ] **Step 2: scrivere i test** in `test/run.test.ts`

```ts
it('non eredita GIT_DIR ma conserva GIT_SSH_COMMAND', async () => {
  process.env.GIT_DIR = '/altrove'; process.env.GIT_SSH_COMMAND = 'ssh -v';
  expect((await git(repo.path, ['rev-parse', '--show-toplevel'])).trim()).toBe(realpathSync(repo.path));
  expect(await git(repo.path, ['-c', 'alias.e=!printenv GIT_SSH_COMMAND', 'e'])).toBe('ssh -v\n');
});
it('non avvia più di 8 processi insieme', …  expect(massimo).toBe(8));
it('riconosce index.lock e non lo elimina', async () => {
  repo.write('.git/index.lock', ''); repo.write('f', '2');
  await expect(git(repo.path, ['add', 'f'], { mode: 'write' })).rejects.toMatchObject({ code: 'locked' });
  expect(existsSync(join(repo.path, '.git/index.lock'))).toBe(true);
});
it('interrompe anche i processi figli degli hook', …  // pre-commit con `sleep 60`
  expect(errore.code).toBe('cancelled'); expect(sleepAncoraVivo).toBe(false));
it('non resta in attesa di una passphrase sul terminale', …  // GIT_SSH_COMMAND che legge /dev/tty
  expect(durataMs).toBeLessThan(5000));
```

- [ ] **Step 3:** `pnpm vitest run test/run.test.ts` → FAIL, modulo mancante.
- [ ] **Step 4: implementare `run.ts`.** Variabili tolte: `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_NAMESPACE`, `GIT_PREFIX`, `GPG_TTY`. Aggiunte: `GIT_TERMINAL_PROMPT=0`, `GIT_EDITOR=true`, `LC_MESSAGES=C` (togliendo `LC_ALL`, così i messaggi sono in inglese ma la codifica resta quella dell'utente). `GIT_LITERAL_PATHSPECS=1` solo in lettura e, nel Task 6, per stage e unstage: se arrivasse agli hook di commit, strumenti come lint-staged smetterebbero di funzionare. Processo `detached` su macOS e Linux: così SSH non trova un terminale su cui restare in attesa e si può chiudere l'intero gruppo; su Windows si usa `taskkill /T /F`. `auth` si riconosce da `Permission denied`, `Authentication failed`, `could not read Username`, `gpg failed to sign`.
- [ ] **Step 5:** stesso comando → PASS; `pnpm typecheck` → nessun errore.
- [ ] **Step 6:** `git commit -m "feat: base del progetto ed esecutore git"`
- [x] **Step 7, con l'utente (non blocca gli altri task):** pagina di prova aperta in Edge con `--app=`, che intercetta `keydown` di Cmd+W, Cmd+T e Cmd+1. L'utente preme i tasti; l'esito si annota qui. **Esito, 16 dicembre 2026, Edge su macOS:** Option+W, Cmd+1, Cmd+T e Cmd+W arrivano tutti alla pagina e la finestra resta aperta. Le scorciatoie con Cmd/Ctrl si usano quindi nella finestra propria; quelle con Option/Alt restano per quando l'interfaccia è aperta in una normale scheda del browser.

### Task 2: Workspace, scoperta e configurazione

**Files:** Create `server/workspace/config.ts`, `server/workspace/discover.ts`, `test/workspace.test.ts`

**Interfaces — Produces:**
- `configDir(): string`: `GITWORKSPACES_HOME` se presente, altrimenti `~/Library/Application Support/GitWorkspaces`, `%APPDATA%\GitWorkspaces`, `$XDG_CONFIG_HOME/gitworkspaces` (o `~/.config/gitworkspaces`).
- `loadWorkspaces(): Promise<Workspace[]>`, `saveWorkspaces(list: Workspace[]): Promise<void>` (file temporaneo e rinomina).
- `discover(ws: Workspace): Promise<RepoInfo[]>`, `repoPaths(path: string): Promise<{ gitDir: string; commonDir: string }>`
- `propose(folder: string): Promise<Workspace[]>`

- [ ] **Step 1: test**
  - `trova i repository fino a 6 livelli e salta node_modules, target, build, dist e le cartelle nascoste`
  - `mette un worktree sotto il suo repository, anche se è fuori dalle radici`: `expect(wt.main).toBe(repo.id)`
  - `non elenca due volte un worktree trovato sia su disco sia da git`
  - `ignora un worktree la cui cartella non esiste più`
  - `rispetta order; i repository nuovi vanno in fondo in ordine alfabetico`
  - `applica excluded ed extra`
  - `propose crea un workspace per ogni sottocartella con almeno 2 repository`: con `s2` (2 repo), `s3` (3), `solo` (1) → `['s2', 's3']`
  - `una configurazione illeggibile non viene sovrascritta`: `loadWorkspaces` fallisce indicando il percorso, il file resta identico
- [ ] **Step 2:** eseguire → FAIL. **Step 3:** implementare; `folder` è il percorso relativo alla radice con `/`; i worktree si leggono con `git worktree list --porcelain -z` (git 2.36) e, se l'opzione manca, senza `-z`. **Step 4:** eseguire → PASS.
- [ ] **Step 5:** `git commit -m "feat: workspace e scoperta dei repository"`

### Task 3: Letture

**Files:** Create `server/git/read.ts`, `test/read.test.ts`

**Interfaces — Consumes:** `git`, `repoPaths`. **Produces:**
- `readStatus(repo: RepoInfo): Promise<RepoStatus>` (`integration` e `otherAhead` li completa il Task 4)
- `readRefs(path: string): Promise<{ ref: string; sha: string; upstream: string | null; gone: boolean; ahead: number; behind: number; date: number }[]>`
- `readLog(path: string, q: { ref: string | null; skip: number; limit: number }): Promise<{ commits: Commit[]; more: boolean }>`
- `readCommit(path: string, sha: string): Promise<{ body: string; files: { code: string; path: string; old?: string }[] }>`
- `readDiff(path: string, what: { sha: string } | { staged: boolean }, file: { path: string; old?: string }): Promise<DiffView>`

- [ ] **Step 1: test**
  - `legge branch, ahead, behind, stash e file`, con un file rinominato: `{ path: 'nuovo', old: 'vecchio', index: 'R', worktree: '.' }`
  - `HEAD staccato`: `branch` è `null`, `head` è l'hash
  - `repository senza commit`: `head` è `null`, il log è vuoto, nessun errore
  - `repository senza remoto`: `hasRemote` è `false`
  - `riconosce rebase, merge, cherry-pick e revert in sospeso`
  - `branch e tag con lo stesso nome "1.1.0" restano distinti`
  - `un merge mostra i file rispetto al primo genitore`
  - `diff di un file nuovo non tracciato`: tutte le righe iniziano con `+`
  - `un diff oltre 300.000 caratteri è troncato`: `truncated` è `true`
  - **`nessuna lettura modifica l'index`:** si aggiorna l'mtime di un file tracciato, si chiamano tutte e cinque le funzioni, poi `expect(statSync(index).mtimeMs).toBe(prima)`
- [ ] **Step 2:** FAIL. **Step 3:** implementare riprendendo i formati NUL di `prototipo/src/git.mjs`; `digest` è lo sha256 del diff intero. **Step 4:** PASS.
- [ ] **Step 5:** `git commit -m "feat: letture di stato, log e diff"`

### Task 4: Stato dei branch e ticket

**Files:** Create `server/git/branches.ts`, `server/workspace/tickets.ts`, `test/branches.test.ts`, `test/tickets.test.ts`

**Interfaces — Consumes:** `readRefs`, `discover`. **Produces:**
- `integrationRef(path: string, ws: Workspace): Promise<string | null>`: scelta manuale, `refs/remotes/origin/develop`, destinazione di `refs/remotes/origin/HEAD`, `null`.
- `isProtected(ref: string, integration: string | null): boolean`
- `readBranches(path: string, ws: Workspace): Promise<BranchInfo[]>`
- `completeStatus(s: RepoStatus, branches: BranchInfo[], integration: string | null): RepoStatus`: riempie `integration` e `otherAhead`, cioè quanti branch diversi da quello corrente sono `ahead` o `diverged`. La usa la rotta `/api/status`.
- `buildTickets(ws: Workspace, repos: RepoInfo[]): Promise<Ticket[]>`

- [ ] **Step 1: test degli stati**, un caso per riga, nell'ordine della spec: vale il primo.

| Situazione | `state` |
|---|---|
| mai inviato, nessun commit proprio | `new` |
| mai inviato, 1 commit | `unpublished` |
| `feature/x` creato da `origin/develop`, che quindi segue `origin/develop`, con 1 commit | `unpublished`, `upstream` `null`: seguire il branch di integrazione con un altro nome non vuol dire essere stato inviato |
| 1 avanti, 1 indietro rispetto al remoto | `diverged` |
| 2 avanti | `ahead` |
| 1 indietro | `behind` |
| inviato, poi portato in develop con merge | `done` |
| inviato, poi portato in develop con cherry-pick (hash diverso) | `done` |
| remoto eliminato, commit assenti da develop | `check` |
| remoto eliminato, squash di 2 commit con il nome del branch nel messaggio | `check`, `hint` uguale all'hash dello squash |
| `check` segnato concluso dall'utente | `done`; torna `check` se il branch si muove |
| allineato al remoto, commit non in develop | `pushed` |

- [ ] **Step 2: test di completeStatus e dei ticket**
  - `otherAhead conta gli altri branch da inviare`: corrente `ahead`, altri `ahead`, `diverged`, `unpublished` → `2`
  - `raggruppa per codice e poi per nome del branch`: S3-1 con `feature/S3-1-a` in due repository e `feature/S3-1-b` in uno → gruppi di 2 e 1
  - `segue l'ordine del workspace`
  - `aggiunge come remoteOnly lo stesso ticket presente solo sul remoto di un altro repository`
  - `non elenca ticket presenti solo sul remoto`
  - `i branch senza codice stanno in code: null, i branch di integrazione non compaiono`
  - `un ticket con soli branch done ha closed: true e sta in fondo`
  - `un'espressione non valida dà errore "invalid" e non blocca gli altri workspace`
  - `la seconda chiamata a dati invariati non esegue git cherry`
- [ ] **Step 3:** FAIL. **Step 4:** implementare. `missing` da `git cherry`, eseguito solo se `rev-list --count` è maggiore di zero. Cache in `configDir()/missing.json` con chiave `hashIntegrazione:hashBranch`, al massimo 5.000 voci, eliminando le meno recenti. `hint`: primo commit di integrazione che contiene il nome del branch, altrimenti il primo con lo stesso titolo (`%s`) dell'ultimo commit mancante. **Step 5:** PASS.
- [ ] **Step 6:** `git commit -m "feat: stato dei branch e vista per ticket"`

### Task 5: Server HTTP e protezione

**Files:** Create `server/http/auth.ts`, `server/http/server.ts`, `server/http/routes.ts`, `server/watch.ts`, `test/http.test.ts`

**Interfaces — Produces:**
- `startServer(o: { port: number; webDir: string }): Promise<{ port: number; newCode(): string; windows(): number; jobs(): number; close(): Promise<void> }>`
- `watchRepos(repos: RepoInfo[], onChange: (id: RepoId) => void): { close(): void }`
- Aiuto per i test successivi: `api(server)` con `get(percorso)`, `post(percorso, corpo)`, `lines(percorso, corpo?)`.

| Metodo e percorso | Risposta |
|---|---|
| `POST /api/session` `{ code }` | `{ token }`; senza token; il codice vale una volta, per 60 s |
| `GET /api/ping` | `{ app: 'gitworkspaces' }` |
| `GET`, `PUT /api/workspaces` · `POST /api/workspaces/propose` `{ folder }` | `Workspace[]` |
| `GET /api/repos?ws` | `RepoInfo[]` |
| `GET /api/status?ws[&repo]` | righe NDJSON `RepoStatus`, appena pronte |
| `GET /api/tickets?ws` · `/api/branches?ws&repo` | `Ticket[]` · `BranchInfo[]` |
| `GET /api/log`, `/api/commit`, `/api/diff`, `/api/replaced` `?ws&repo…` | tipi condivisi |
| `POST /api/run` `{ ws, repo, operation }` · `POST /api/cancel` `{ job }` | righe NDJSON `JobLine` (Task 6) |
| `POST /api/group/preview`, `/api/group/run` `{ ws, action, targets }` | `GroupRow[]` · righe NDJSON `GroupResult` (Task 8) |
| `GET`, `PUT /api/ui` | stato dell'interfaccia, JSON fino a 256 KB |
| `GET /api/events` | righe NDJSON `ServerEvent`, `alive` ogni 20 s |

- [ ] **Step 1: test di protezione**, uno per riga: senza token → 401; `Origin: https://evil.example` → 403; `Host: evil.example` → 403; POST senza `Content-Type: application/json` → 415; corpo oltre 1 MB → 413; repository sconosciuto → 404; `sha=--output=x` → 400; `ref=--all` → 400; codice di sessione riusato → 401; nessuna intestazione `Access-Control-Allow-Origin`; file del token con permessi `600` (non su Windows); ascolto solo su `127.0.0.1`; `Host: localhost:<porta>` → 403, perché un altro utente del computer potrebbe occupare `[::1]` sulla stessa porta e ricevere il codice di apertura. L'indirizzo è sempre `http://127.0.0.1:<porta>`.
- [ ] **Step 2: test di comportamento**
  - `un repository eliminato dal disco dà una riga con error, gli altri sono completi`
  - `lo stato arriva a righe`: con un repository lento, la prima riga arriva prima della fine
  - `un commit fatto dal terminale produce un evento changed entro 2 s`
  - `ui sopravvive al riavvio del server`
- [ ] **Step 3:** FAIL. **Step 4:** implementare. Token persistente di 32 byte in `configDir()/token`, inviato nell'intestazione `x-gitworkspaces-token`. Nell'indirizzo di apertura c'è solo il codice monouso (`#c=…`), perché gli argomenti di un processo sono visibili ad altri utenti del computer. CSP e intestazioni come in `prototipo/src/server.mjs`. L'osservatore segue cartella git, `refs/heads` e `refs/remotes`, con raggruppamento di 300 ms, senza osservare gli alberi di lavoro. **Step 5:** PASS.
- [ ] **Step 6:** `git commit -m "feat: server locale protetto ed eventi"`

### Task 6: Stage, commit e amend

**Files:** Create `server/git/queue.ts`, `server/git/write.ts`, `test/commit.test.ts`; Modify `server/http/routes.ts`

**Interfaces — Produces:**
- `enqueue<T>(commonDir: string, work: () => Promise<T>): Promise<T>`
- `execute(ctx: { repo: RepoInfo; ws: Workspace; signal: AbortSignal; onOutput(text: string): void }, operation: Operation): Promise<string>`: restituisce il messaggio per l'utente, oppure lancia `GitError`.

- [ ] **Step 1: test** (attraverso `/api/run`)
  - `stage e unstage agiscono solo sul file indicato`, per ciascuno di: `con spazi.txt`, `perché.txt`, `-trattino`, `[a].txt` in presenza di `a.txt`, `a\ncapo` (non su Windows)
  - `stage di un file eliminato registra l'eliminazione`
  - `unstage funziona prima del primo commit`
  - `hunk mette in stage solo il secondo blocco`, e il contrario da stage; anche senza a capo finale
  - `hunk su un diff con hunkable false dà "invalid" e non cambia nulla`: file ISO-8859-1, file diventato collegamento simbolico, file in conflitto
  - `hunk con digest superato dà "stale" e non cambia nulla`
  - `il messaggio conserva una riga che inizia con #`
  - `amend cambia il messaggio e conserva l'autore`
  - `primo commit in un repository vuoto`
  - `gli hook ricevono l'ambiente dell'utente`: un `pre-commit` che esegue `git add '*.txt'` trova i file, quindi `GIT_LITERAL_PATHSPECS` non gli arriva
  - `un hook che fallisce dà "failed"; il suo output arriva prima di end; HEAD è invariato`
  - `cancel durante un hook lento dà "cancelled"; HEAD è invariato`
  - `due operazioni sullo stesso repository, o su un suo worktree, non si sovrappongono`
  - `chiudere la connessione non interrompe l'operazione`
- [ ] **Step 2:** FAIL. **Step 3:** implementare. File passati con `--pathspec-from-file=- --pathspec-file-nul`; messaggio con `commit -F -`; unstage con `reset -q`; blocco con `apply --cached [--reverse]` sull'intestazione più il singolo blocco. **Step 4:** PASS.
- [ ] **Step 5:** `git commit -m "feat: stage, commit e amend"`

### Task 7: Branch, fetch, pull e push

**Files:** Modify `server/git/write.ts`, `server/git/read.ts`, `server/http/routes.ts`; Create `test/sync.test.ts`

**Interfaces — Produces:** `readReplaced(path: string, ref: string): Promise<Replaced>`; in `execute` le operazioni `fetch`, `pull`, `push`, `forcePush`, `createBranch`, `switch`, `mergetool`.

- [ ] **Step 1: test**
  - `mergetool avvia lo strumento configurato nel repository` (uno script di prova che scrive il file) `e, finché è aperto, non blocca le altre operazioni`
  - `fetch elimina i riferimenti remoti spariti`
  - `pull avanza in fast-forward`; `pull su branch divergente dà "diverged" e non cambia nulla`
  - `pull e push con HEAD staccato danno "invalid"`; `senza remoto danno "noRemote"`
  - `il primo push imposta il branch seguito`
  - `push invia il branch indicato, non quello corrente`
  - `push e forcePush vanno al branch seguito anche se ha un nome diverso`: locale `lavoro`, remoto `feature/S3-9-x` → cambia solo `refs/heads/feature/S3-9-x`
  - `push di un branch che segue develop con un altro nome crea origin/<nome del branch> e lo segue; develop sul remoto resta invariato`
  - `un branch locale che segue develop con un altro nome è protetto dal push forzato`
  - `push dà "stale" se il branch non è più a sha`
  - `push rifiutato dal remoto dà "rejected"`
  - `forcePush dopo un amend sostituisce il commit`
  - `forcePush dà "rejected" se il remoto non è più a remoteSha`
  - `forcePush su develop, master, main e sul branch di integrazione scelto a mano dà "protected", senza contattare il remoto`
  - `readReplaced.integrated è true dopo un amend locale, false se il commit remoto è di un collega e non è mai stato nel branch locale`
  - `createBranch parte da refs/remotes/origin/develop, ci si sposta e non segue develop`
  - `createBranch con nome non valido o già esistente dà "invalid"`
  - `switch su un branch solo remoto crea quello locale che lo segue`
  - `switch porta con sé modifiche compatibili; altrimenti dà "dirty" ed elenca i file`
  - `switch su un branch aperto in un altro worktree dà "invalid" con il percorso`
- [ ] **Step 2:** FAIL. **Step 3:** implementare. Push con `--porcelain` e refspec completo; remoto quello seguito dal branch, altrimenti `origin`, altrimenti l'unico presente; forzato con `--force-with-lease=refs/heads/<nome sul remoto>:<remoteSha>`; pull come fetch seguito da `merge --ff-only`; `mergetool` con `git mergetool --no-prompt`, fuori dalla coda; `integrated` cercando `remoteSha` tra gli antenati e nel reflog del branch; creazione con `switch --no-track -c`. **Step 4:** PASS.
- [ ] **Step 5:** `git commit -m "feat: branch, fetch, pull e push"`

### Task 8: Azioni di gruppo

**Files:** Create `server/workspace/group.ts`, `test/group.test.ts`; Modify `server/http/routes.ts`

**Interfaces — Consumes:** `readBranches`, `readStatus`, `execute`, `isProtected`. **Produces:**
- `preview(ws: Workspace, action: GroupAction, targets: GroupTarget[]): Promise<GroupRow[]>`. Con `targets` vuoto vale tutto il workspace: per il push, ogni branch con commit da inviare.
- `runGroup(ws: Workspace, action: GroupAction, targets: GroupTarget[], onResult: (r: GroupResult) => void): Promise<void>`

- [ ] **Step 1: test dell'anteprima di push**: `ahead` → selezionato; `unpublished` e `check` → visibili, non selezionati, con avviso; branch di integrazione con commit → non selezionato, con avviso "Push diretto su develop"; `diverged` → saltato con motivo; `done`, `pushed` e `new` → assenti.
- [ ] **Step 2: test dell'anteprima di pull**: `behind` → selezionato; `diverged`, HEAD staccato, operazione in sospeso → saltati con motivo; branch di un ticket non corrente → saltato con "Non è il branch corrente".
- [ ] **Step 3: test dell'esecuzione**
  - `un errore non ferma gli altri`: 3 repository, il secondo rifiuta → `[true, false, true]`
  - `un branch mosso dopo l'anteprima dà "stale" e il remoto resta invariato; gli altri partono`
  - `fetch avviene una volta per repository anche con 2 worktree`
  - `forcePush non è un'azione accettata`: 400
  - `con autoFetchMinutes a 10 il fetch del workspace parte ogni 10 minuti; con null non parte mai` (tempi simulati); un errore di rete non mostra avvisi, resta la data dell'ultimo fetch riuscito
- [ ] **Step 4:** FAIL. **Step 5:** implementare, al massimo 4 operazioni di rete insieme. **Step 6:** PASS.
- [ ] **Step 7:** `git commit -m "feat: fetch, pull e push di gruppo"`

### Task 9: Interfaccia: workspace, tab e barra laterale

**Files:** Create `angular.json`, `web/src/main.ts`, `web/src/styles.css`, `web/src/app/core/{api,store}.ts`, `web/src/app/shell/{shell,workspace-tabs,repo-tabs,sidebar,workspace-setup}.ts`, test accanto ai file

**Interfaces — Produces:**
- `Api`: un metodo per ogni percorso del Task 5; `lines<T>(…): AsyncIterable<T>` per le risposte a righe.
- `Store` (signal): `workspaces`, `active`, `repos`, `status: Signal<ReadonlyMap<RepoId, RepoStatus>>`, `tickets`, `tabs`, `activeTab: Signal<'overview' | RepoId>`; metodi `openRepo(id)`, `closeTab(id)`, `selectWorkspace(id)`, `refresh(ids?)`.

- [ ] **Step 1: test dello store**
  - `openRepo su un repository già aperto attiva la sua tab senza duplicarla`
  - `closeTab attiva la tab vicina; l'ultima porta alla panoramica`
  - `ogni workspace ritrova tab, tab attiva, filtri e branch del grafo dopo selectWorkspace e dopo un nuovo avvio`
  - `una tab di un repository non più presente viene tolta senza errori`
  - `una risposta lenta del workspace precedente non cambia quello attivo`
  - `i totali contano i repository, non i commit`: 2 repository con 3 commit ciascuno → `↑2`
- [ ] **Step 2: test dei componenti**
  - `le macrotab in eccesso finiscono nel menù a tendina, mai quella attiva`
  - `due repository "portal" mostrano anche la cartella`
  - `i worktree stanno sotto il loro repository`
  - `la ricerca trova per nome, cartella e branch; i filtri sono Da inviare, Modificati, Con stash, In sospeso`
  - `un preferito sale in cima e ci resta dopo un nuovo avvio`
  - `alla prima apertura propone i workspace trovati e salva solo quelli confermati`
  - `Cmd+W e Option+W chiudono la tab attiva e annullano l'azione del browser; sulla Panoramica la annullano soltanto`
  - `un nome di branch "<img src=x onerror=…>" compare come testo`
- [ ] **Step 3:** FAIL. **Step 4:** implementare con componenti standalone, signal e CDK (trascinamento, finestre di dialogo). Colori e tema da `prototipo/public/style.css`. Le impostazioni di un workspace permettono di cambiare nome, radici, esclusi, ordine, espressione del ticket, branch di integrazione e fetch periodico. Scorciatoie, in base al tasto fisico (`event.code`): Cmd/Ctrl+W oppure Option/Alt+W chiude la tab, e sulla Panoramica non fa nulla, così non si chiude la finestra per errore; Cmd/Ctrl+1…9 oppure Option/Alt+1…9 cambia workspace; Option/Alt+frecce sinistra e destra cambia tab; Cmd/Ctrl+T porta alla ricerca dei repository. Stato riletto al ritorno in primo piano e ogni 30 s per la tab visibile. **Step 5:** PASS e `pnpm build` senza errori.
- [ ] **Step 6:** `git commit -m "feat: interfaccia a workspace e tab"`

### Task 10: Interfaccia: panoramica e azioni di gruppo

**Files:** Create `web/src/app/overview/{overview,repo-table,ticket-list,group-dialog}.ts` e test

**Interfaces — Consumes:** `Store`, `Api.groupPreview`, `Api.groupRun`. **Produces:** `GroupDialog.open(action: GroupAction, targets: GroupTarget[])`

- [ ] **Step 1: test**
  - `la tabella mostra "+2 altri branch" quando otherAhead è 2`
  - `il testo è "non in master" quando integration è refs/remotes/origin/master`
  - `etichette degli stati`: nuovo, mai inviato, divergente ↑N ↓M, ↑N da inviare, ↓N da ricevere, concluso, da controllare, inviato
  - `da un ticket si aprono tutti i suoi repository in tab; le azioni valgono per il ticket o per un solo gruppo`
  - `un branch indietro mostra "2 dietro" quando late è 2`
  - `un branch remoteOnly è segnato "solo sul remoto"; se in un ticket sono più di 3 stanno chiusi in una riga "altri 29 branch solo sul remoto"`
  - `i ticket chiusi sono compressi in fondo`
  - `"Segna concluso" compare solo su "da controllare"`
  - `il dialogo parte dalle righe selezionate dal server e conferma solo quelle`
  - `a fine esecuzione "Riprova" riguarda solo le righe fallite`
  - `il fetch parte senza anteprima`
  - `accanto a ↑ e ↓ si legge quando è avvenuto l'ultimo fetch`
- [ ] **Step 2:** FAIL. **Step 3:** implementare; i conteggi "non in …" compaiono quando arrivano, senza spostare le righe. **Step 4:** PASS.
- [ ] **Step 5:** `git commit -m "feat: panoramica per repository e per ticket"`

### Task 11: Interfaccia: grafo e dettagli

**Files:** Create `web/src/app/repo/{repo-tab,graph,lanes,commit-detail,diff-view}.ts` e test

**Interfaces — Produces:** `createLanes(): (c: { sha: string; parents: string[] }) => LaneRow`, con `LaneRow { col: number; color: number; top: Edge[]; bottom: Edge[]; merge: boolean }` ed `Edge { from: number; to: number; color: number }`; `<app-diff-view [diff] [hunkAction] (hunk)>`.

- [ ] **Step 1: test delle corsie**: storia lineare → sempre colonna 0; branch e merge → la seconda corsia si apre al merge e si richiude al commit comune; merge con 3 genitori → tre archi in basso; due radici → nessun arco sospeso; due pagine da 300 → stesso risultato di una da 600.
- [ ] **Step 2: test dei componenti**
  - `con 5.000 commit nel DOM ci sono meno di 100 righe`
  - `scegliere un branch ricarica il grafo e la scelta viene ricordata`
  - `frecce su e giù cambiano il commit selezionato`
  - `una risposta in ritardo non sostituisce il commit selezionato dopo`
- [ ] **Step 3:** FAIL. **Step 4:** implementare partendo da `prototipo/public/lanes.js`. **Step 5:** PASS.
- [ ] **Step 6:** `git commit -m "feat: grafo e dettagli dei commit"`

### Task 12: Interfaccia: modifiche e operazioni

**Files:** Create `web/src/app/repo/{changes,commit-form,repo-actions,branch-menu,force-push-dialog,job-output}.ts` e test

- [ ] **Step 1: test**
  - `un file modificato sia in stage sia fuori compare in entrambi gli elenchi`
  - `Commit è disattivato senza messaggio o senza file in stage; con amend basta il messaggio`
  - `attivando amend il messaggio dell'ultimo commit viene proposto; disattivandolo torna la bozza`
  - `la bozza del messaggio sopravvive al cambio di tab`
  - `se il commit fallisce il messaggio resta`
  - `con hunkable false i pulsanti dei blocchi non ci sono e si legge che il file si mette in stage solo per intero`
  - `dopo un amend di un commit già inviato il pulsante diventa "Push forzato…" e apre il dialogo`
  - `il dialogo elenca i commit sostituiti e, se integrated è false, avvisa che sono di altri`
  - `su un branch protetto il push forzato non è disponibile, con spiegazione`
  - `"locked" mostra "Un altro programma sta usando questo repository" e Riprova`
  - `"diverged" spiega che rebase e merge arriveranno in seguito`
  - `con un'operazione in sospeso compare un avviso con il nome dell'operazione, e per i conflitti "Apri strumento esterno"`
  - `Interrompi chiama cancel con il job giusto`
- [ ] **Step 2:** FAIL. **Step 3:** implementare. **Step 4:** PASS.
- [ ] **Step 5:** `git commit -m "feat: modifiche, commit e push dall'interfaccia"`

### Task 13: Comando, finestra e icona

**Files:** Create `server/cli.ts`, `server/launch.ts`, `server/icon.ts`, `assets/icon.icns`, `README.md`, `test/cli.test.ts`, `scripts/build.mjs`

**Interfaces — Produces:** comandi `gitworkspaces [folder]`, `gitworkspaces icon`, `gitworkspaces icon --remove`, `gitworkspaces token --regenerate`; opzioni `--port`, `--no-open`, `--help`, `--version`. `[folder]` apre la creazione dei workspace con quella cartella già indicata.
- `shellEnvironment(): Promise<NodeJS.ProcessEnv>`, `openWindow(url: string): Promise<'edge' | 'chrome' | 'browser'>`

- [ ] **Step 1: test**
  - `la finestra si apre su http://127.0.0.1, mai su localhost`
  - `un secondo avvio riusa il server attivo`: stessa porta, un solo processo
  - `se la 4810 è occupata da un altro programma usa la successiva`
  - `avviato dall'icona si spegne 5 minuti dopo l'ultima finestra, non durante un'operazione` (tempi simulati)
  - `avviato da terminale non si spegne da solo`
  - `shellEnvironment legge PATH anche se il profilo della shell stampa altro testo, e dopo 5 s rinuncia`
  - `gitworkspaces icon crea GitWorkspaces.app` nella cartella indicata da `GITWORKSPACES_APPS`, con `node` e `cli` in percorsi assoluti; ripetuto, la aggiorna; `--remove` elimina solo un'app creata da GitWorkspaces
  - `se il node registrato non esiste più, l'avviatore lo cerca nella shell`
  - `git assente o precedente alla 2.36: messaggio chiaro e uscita 1`
  - `pacchetto`: `pnpm pack`, installazione in una cartella temporanea con spazi e senza rete, avvio, `GET /` → 200; nessun file di `prototipo/`, `test/` o `web/src` nell'archivio; `dependencies` vuoto
- [ ] **Step 2:** FAIL. **Step 3:** implementare. L'app è uno script in un bundle creato sul posto; un errore di avvio si mostra con `osascript` `display alert`. **Step 4:** PASS.
- [ ] **Step 5: con l'utente:** `gitworkspaces icon`, doppio clic, la finestra si apre; un commit di prova su una copia esegue un hook che usa `node`.
- [ ] **Step 6:** `git commit -m "feat: comando e icona per macOS"`

### Task 14: Verifica finale

**Files:** Create `scripts/misura.mjs`, `docs/verifica-fase-1.md`

- [ ] **Step 1:** `pnpm typecheck && pnpm test && pnpm build` → tutto verde.
- [ ] **Step 2: prestazioni sui repository veri, solo letture.** `scripts/misura.mjs` apre Synergy3 e riporta la mediana di 5 giri. Atteso: prime righe entro 0,5 s, stato completo entro 2 s. Gli `index` di tutti i repository restano invariati.
- [ ] **Step 3: scritture su copie.** `git clone --mirror` di tre repository in una cartella temporanea come remoti, più i rispettivi cloni; da lì: modifica, stage di un blocco, commit, amend, push forzato, push di gruppo con un remoto che rifiuta. Controllare con git da terminale.
- [ ] **Step 4: aspetto.** Tema chiaro e scuro, finestra larga 1440 e 1000, uso da sola tastiera, 35 repository in elenco.
- [ ] **Step 5:** annotare esiti e limiti in `docs/verifica-fase-1.md`; i test su Windows e Linux restano dichiarati come non eseguiti finché non c'è una macchina su cui farli.
- [ ] **Step 6:** `git commit -m "docs: verifica della fase 1"`. Poi l'utente prova GitWorkspaces e decide se proseguire con la fase 2.
