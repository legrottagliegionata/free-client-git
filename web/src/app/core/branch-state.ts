import type { BranchInfo, BranchState, RepoInfo, RepoStatus } from '../../../../shared/api';
import { PROTECTED_NAMES } from '../../../../shared/protected';
import type { Tone } from '../ui/badge';
import type { IconName } from '../ui/icon';

/** Come si mostra lo stato di un branch. up e down: numeri da mettere accanto al testo, ognuno con la sua icona. */
export interface StateLabel {
  kind: BranchState | 'remote' | 'deleted' | 'local' | 'aligned';
  tone: Tone; icon: IconName; text: string; up?: number; down?: number;
  /** Che cosa vuol dire, per chi non lo sa. */
  meaning: string;
}

const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/';

/** Nome senza prefisso: "feature/x" per refs/heads/feature/x e per refs/remotes/origin/feature/x. */
export function shortRef(ref: string): string {
  if (ref.startsWith(HEADS)) return ref.slice(HEADS.length);
  return ref.startsWith(REMOTES) ? ref.slice(REMOTES.length).replace(/^[^/]*\//, '') : ref;
}

/** Nome da mostrare del branch di integrazione; senza, una parola che non ne inventa uno. */
export const integrationName = (ref: string | null | undefined): string => (ref ? shortRef(ref) : 'integrazione');

/** Quanti commit del branch non sono in quello di integrazione; vuoto se non si sa, o se il branch non ne ha ancora di propri. */
export function missingText({ missing, state }: BranchInfo, integration: string | null | undefined): string {
  if (missing === null || state === 'new') return '';
  return missing === 0 ? `tutto in ${integrationName(integration)}` : `${missing} non in ${integrationName(integration)}`;
}

const ahead = (count: number): StateLabel => ({ kind: 'ahead', tone: 'up', icon: 'up', text: `${count} da inviare`, meaning: 'Ha commit che il suo branch remoto non ha' });
const behind = (count: number): StateLabel => ({ kind: 'behind', tone: 'down', icon: 'down', text: `${count} da ricevere`, meaning: 'Il remoto ha commit che il branch non ha' });
const diverged = (up: number, down: number): StateLabel => ({ kind: 'diverged', tone: 'mod', icon: 'sync', text: 'divergente', up, down, meaning: 'Qui e sul remoto ci sono commit diversi' });

export function stateOf(branch: BranchInfo, remoteOnly: boolean): StateLabel {
  if (remoteOnly) return { kind: 'remote', tone: 'neutral', icon: 'cloud', text: 'solo sul remoto', meaning: 'Il branch esiste sul remoto, ma non in questo repository' };
  switch (branch.state) {
    case 'new': return { kind: 'new', tone: 'neutral', icon: 'branch', text: 'nuovo', meaning: 'Mai inviato e senza commit propri' };
    case 'unpublished': return { kind: 'unpublished', tone: 'stash', icon: 'plus', text: 'mai inviato', meaning: 'Ha commit propri e non segue un branch remoto' };
    case 'diverged': return diverged(branch.ahead, branch.behind);
    case 'ahead': return ahead(branch.ahead);
    case 'behind': return behind(branch.behind);
    case 'done': return { kind: 'done', tone: 'neutral', icon: 'check', text: 'concluso', meaning: 'Tutti i suoi commit sono nel branch di integrazione, oppure lo hai segnato così' };
    case 'check': return { kind: 'check', tone: 'bad', icon: 'warn', text: 'da controllare', meaning: 'Il branch remoto è stato eliminato, ma alcuni commit non risultano integrati' };
    case 'pushed':
      // Senza branch di integrazione il server non può dire se è concluso.
      if (branch.gone) return { kind: 'deleted', tone: 'bad', icon: 'warn', text: 'eliminato dal remoto', meaning: 'Il branch remoto non c’è più e non si sa se i commit sono stati integrati' };
      return { kind: 'pushed', tone: 'up', icon: 'check', text: 'inviato', meaning: 'Allineato al remoto, con commit non ancora integrati' };
  }
}

/** Stato del branch corrente: i numeri sono quelli dello stato, più freschi; il resto viene dai ticket se parlano dello stesso commit. */
export function stateOfRepo(status: RepoStatus, info: BranchInfo | undefined): StateLabel | null {
  if (status.error !== undefined || status.branch === null) return null;
  if (status.ahead && status.behind) return diverged(status.ahead, status.behind);
  if (status.ahead) return ahead(status.ahead);
  if (status.behind) return behind(status.behind);
  if (info && info.sha === status.head && !info.ahead && !info.behind) return stateOf(info, false);
  if (status.upstream === null) return { kind: 'local', tone: 'neutral', icon: 'branch', text: 'solo locale', meaning: 'Non segue un branch remoto' };
  return { kind: 'aligned', tone: 'neutral', icon: 'check', text: 'allineato', meaning: 'Allineato al remoto' };
}

/** La cartella in cui un branch è aperto; per id, perché il workspace può raggiungerla con un altro percorso. */
export const isOpenIn = ({ worktree, worktreeId }: BranchInfo, repo: RepoInfo): boolean => (worktreeId === undefined ? worktree === repo.path : worktreeId === repo.id);

/** Lo stato in una frase, per i nomi accessibili. */
export function stateText({ text, up, down }: StateLabel): string {
  return up === undefined ? text : `${text}: ${up} da inviare, ${down} da ricevere`;
}

// Le stesse regole dell'anteprima sul server: servono solo a contare prima di chiederla, poi decide lei.

/** Che cosa farebbe l'anteprima del push: selezionato, mostrato con un avviso, saltato, oppure niente da inviare. */
export type PushKind = 'ready' | 'confirm' | 'blocked' | null;

export function pushOf(branch: BranchInfo, integration: string | null): PushKind {
  const name = shortRef(branch.ref);
  switch (branch.state) {
    case 'ahead': {
      const shielded = PROTECTED_NAMES.has(name) || (integration !== null && name === shortRef(integration));
      return !shielded && branch.upstream !== null && shortRef(branch.upstream) === name ? 'ready' : 'confirm';
    }
    case 'unpublished': case 'check': return 'confirm';
    case 'diverged': return 'blocked';
    case 'pushed': return branch.gone ? 'confirm' : null;
    default: return null;
  }
}

/** Vero se l'anteprima del pull lo selezionerebbe: avanzamento diretto dal branch con lo stesso nome. */
export function pullsAlone(s: RepoStatus): boolean {
  return s.error === undefined && s.pending === null && s.branch !== null && s.upstream !== null
    && s.behind > 0 && s.ahead === 0 && s.upstream.slice(s.upstream.indexOf('/') + 1) === s.branch;
}
