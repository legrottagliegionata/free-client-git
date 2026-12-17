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
/** Una pagina del grafo. version: impronta di branch, tag e HEAD; se non cambia, non cambia nemmeno il grafo. */
export interface LogPage {
  commits: Commit[]; more: boolean;
  version: string; shallow: boolean;             // shallow: clone parziale, la storia più vecchia non c'è
  refs?: string[];                               // branch locali e remoti tra cui scegliere, dal più recente: solo con la prima pagina
  trunk?: string | null;                         // il commit più recente del branch di integrazione tra quelli di questo grafo: solo con la prima pagina
  unchanged?: true;                              // la versione è quella che chi chiede conosce già: i commit non sono inclusi
}
export interface Signature { name: string; email: string; date: number } // date: secondi
/** Una voce dei file di un commit, rispetto al primo genitore. Righe null: file binario. */
export interface CommitFile { code: string; path: string; old?: string; added: number | null; removed: number | null }
export interface CommitDetail { sha: string; parents: string[]; refs: string[]; author: Signature; committer: Signature; body: string; files: CommitFile[] }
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
export interface GroupTarget {
  repo: RepoId; ref: string | null; sha: string | null;
  destination?: string | null; warning?: string | null; // ciò che l'utente ha visto: obbligatori per eseguire push e pull. Le righe li hanno già
}
export interface GroupRow {
  target: GroupTarget; commits: number; selected: boolean; skip: string | null; warning: string | null;
  destination: string | null;                    // push: dove va (origin/x); pull: da dove arriva; fetch: null
}
export interface GroupResult {
  target: GroupTarget; ok: boolean; code?: ErrorCode; message: string;
  output?: string;                               // fine dell'output di git, quando serve a capire l'esito
}
export type GroupLine = { type: 'start'; job: string } | GroupResult; // la prima riga porta l'id per /api/cancel
/**
 * Lavoro in corso o in coda. started, ended: millisecondi. Solo per le azioni di gruppo: targets e results, gli esiti arrivati
 * finora; e restano nell'elenco per qualche minuto anche finite (ended), per chi nel frattempo ha perso la risposta.
 */
export interface JobInfo {
  id: string; kind: Operation['op'] | `group-${GroupAction}`; repos: RepoId[]; started: number;
  targets?: GroupTarget[]; results?: GroupResult[]; ended?: number;
}
/**
 * Che cosa può essere cambiato in un repository o in un worktree.
 * index: solo lì, l'indice o un'operazione in sospeso. tags: solo i tag. shared: branch, branch remoti o stash, che ha in comune con
 * i suoi worktree; l'indice e HEAD di quella cartella no. refs: entrambe le cose. worktrees: anche l'elenco dei worktree.
 */
export type ChangeKind = 'index' | 'tags' | 'shared' | 'refs' | 'worktrees';
/** what assente: può essere cambiato tutto. */
export type ServerEvent = { type: 'changed'; repo: RepoId; what?: ChangeKind } | { type: 'workspaces' } | { type: 'alive'; build?: string };
