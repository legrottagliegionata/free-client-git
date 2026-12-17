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
/** Codici di porcelain v2, '.' = invariato. mark: segno del contenuto, "cartella indice": se è uguale, il file è ancora quello. */
/** Un repository riconosciuto da un percorso, anche se non è in nessun workspace. */
export interface FoundRepo { id: RepoId; path: string; name: string }
export interface FileChange { path: string; old?: string; index: string; worktree: string; mark?: string }
export type Pending = 'rebase' | 'merge' | 'cherry-pick' | 'revert' | null;
export interface RepoStatus {
  id: RepoId; error?: string; head: string | null; branch: string | null; // branch null = HEAD staccato
  missing?: true;                                // con error: la cartella non esiste più
  upstream: string | null; ahead: number; behind: number; otherAhead: number;
  files: FileChange[]; stash: number; pending: Pending; lastFetch: number | null; hasRemote: boolean;
  integration: string | null;
  remote?: string;                               // dove va un branch mai inviato; assente se non ci sono remoti, o se sono più d'uno e non si sa quale
  staged?: string;                               // impronta di ciò che è in stage; assente se non c'è nulla
  message?: string;                              // di un merge in sospeso: il messaggio che git ha preparato
}
export type BranchState = 'new' | 'unpublished' | 'diverged' | 'ahead' | 'behind' | 'done' | 'check' | 'pushed';
export interface BranchInfo {
  ref: string; sha: string; upstream: string | null; gone: boolean; ahead: number; behind: number;
  missing: number | null; late: number | null;   // non in integrazione / commit di integrazione che mancano al branch
  state: BranchState; hint: string | null;       // hash trovato in integrazione, per lo stato 'check'
  worktree: string | null;                       // percorso in cui è aperto
  worktreeId?: RepoId;                           // la stessa cartella come id: due percorsi diversi possono portare lì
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
/**
 * Perché un commit del remoto si sostituisce solo con una conferma. author: lo ha scritto un altro; committer: è dell'utente, ma un altro
 * lo ha riscritto; unseen: è dell'utente, ma non è mai stato nel branch locale. name ed email: di chi è il lavoro.
 */
export interface Lost { name: string; email: string; why: 'author' | 'committer' | 'unseen' }
/** Che cosa cambierebbe sul remoto con un push del branch, secondo l'ultimo fetch. commits: quelli che un push forzato toglierebbe. */
export interface Replaced {
  remoteSha: string | null;                      // null: sul remoto quel branch non c'è
  integrated: boolean;                           // tutti quei commit sono già stati nel branch locale
  previous: boolean;                             // sono la versione precedente di commit che il branch ha ancora
  commits: (Commit & { lost?: Lost })[];
  sha: string;                                   // il branch locale, e i suoi commit che il remoto non ha
  added: (Commit & { unsent?: true })[];         // unsent: il remoto non ha nemmeno un commit con lo stesso cambiamento
  /** Gli elenchi hanno al massimo 100 voci. */
  total: { added: number; replaced: number; lost: number; unsent: number };
  you: string | null;                            // l'indirizzo dell'utente in questo repository
  destination: string;                           // dove andrebbe il push: "origin/x"
  warning: string | null;                        // ciò che va letto prima, lo stesso dell'anteprima di gruppo
}
/** Com'era un file quando l'utente lo ha scelto: l'impronta delle differenze che vedeva, o il segno che ne dava l'elenco. old: si muove con lui. */
export interface SeenFile { path: string; old?: string; digest?: string; mark?: string }
/** Ciò che mostrava l'interfaccia quando l'utente ha chiesto il commit: se non è più così, il commit non si fa. */
export interface Seen { head: string | null; branch: string | null; pending: Pending; staged: string | null }

export type Operation =
  | { op: 'stage' | 'unstage'; paths: string[]; seen?: SeenFile[] }
  | { op: 'hunk'; path: string; staged: boolean; hunk: number; digest: string }
  | { op: 'commit'; message: string; amend: boolean; seen?: Seen }
  | { op: 'fetch' }
  | { op: 'pull'; ref?: string; destination?: string }             // ref e destination: il branch e il branch remoto che l'utente ha visto
  | { op: 'push'; ref: string; sha: string; destination?: string; warning?: string | null }  // destination e warning: ciò che l'utente ha visto
  | { op: 'forcePush'; ref: string; sha: string; remoteSha: string; destination?: string }
  | { op: 'createBranch'; name: string; from: string }
  | { op: 'switch'; ref: string }
  | { op: 'mergetool' };
export type ErrorCode = 'locked' | 'stale' | 'rejected' | 'diverged' | 'protected' | 'dirty' | 'auth' | 'noRemote' | 'cancelled' | 'invalid' | 'failed';
/** check: l'esito va letto e controllato. È riuscito con una riserva, oppure non si sa se sul remoto è cambiato qualcosa. */
export interface Outcome { ok: boolean; code?: ErrorCode; message: string; check?: true; files?: string[] } // files: quelli di cui parla il messaggio
export type JobLine =
  | { type: 'start'; job: string } | { type: 'output'; text: string }
  | { type: 'end' } & Outcome;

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
 * Lavoro in corso o in coda. started, ended: millisecondi. Resta nell'elenco per qualche minuto anche finito (ended), per chi nel
 * frattempo ha perso la risposta; non quelli che toccano solo l'indice. targets e results, gli esiti arrivati finora, solo per le
 * azioni di gruppo; output, la fine di ciò che ha scritto git, e outcome solo per le altre.
 */
export interface JobInfo {
  id: string; kind: Operation['op'] | `group-${GroupAction}`; repos: RepoId[]; started: number;
  targets?: GroupTarget[]; results?: GroupResult[]; ended?: number;
  output?: string; outcome?: Outcome;
  stopping?: number;                             // quando se ne è chiesta l'interruzione: un hook può avere ancora qualcosa da rimettere a posto
}
/**
 * Che cosa può essere cambiato in un repository o in un worktree.
 * index: solo lì, l'indice o un'operazione in sospeso. tags: solo i tag. shared: branch, branch remoti o stash, che ha in comune con
 * i suoi worktree; l'indice e HEAD di quella cartella no. refs: entrambe le cose. worktrees: anche l'elenco dei worktree.
 */
export type ChangeKind = 'index' | 'tags' | 'shared' | 'refs' | 'worktrees';
/** what assente: può essere cambiato tutto. */
export type ServerEvent = { type: 'changed'; repo: RepoId; what?: ChangeKind } | { type: 'workspaces' } | { type: 'alive'; build?: string };
/** Il messaggio di commit che si sta scrivendo. amend: quello con cui si corregge il commit head, se lo si è cominciato; on: la correzione è attiva. */
export interface SavedDraft {
  text: string; at: number;
  branch?: string | null;                        // il branch su cui la si è cominciata; null con HEAD staccato
  amend: { head: string; text: string; on: boolean; branch?: string | null } | null;
}
/** Bozze per repository e per finestra: due finestre sullo stesso repository non si cancellano a vicenda. */
export type Drafts = Record<RepoId, Record<string, SavedDraft>>;
