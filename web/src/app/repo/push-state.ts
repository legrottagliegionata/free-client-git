import type { BranchInfo, Replaced, RepoStatus } from '../../../../shared/api';
import { shortRef } from '../core/branch-state';
import { plural } from '../core/repos';
import { refName } from './labels';

/** Gli stessi nomi che il server protegge sempre, oltre al branch di integrazione. */
const PROTECTED = new Set(['develop', 'master', 'main']);
export const isShielded = (name: string, integration: string | null): boolean => PROTECTED.has(name) || (integration !== null && shortRef(integration) === name);

export interface PushState {
  /** diverged: il remoto ha commit che qui non sono mai passati; premendo si spiega, e non parte nulla. */
  kind: 'push' | 'publish' | 'force' | 'diverged';
  label: string; count: number;
  /** Perché non si può premere. */
  why: string | null;
  /** "origin/x": dove andrebbe. Il server la ricontrolla prima di inviare. */
  destination: string | null;
  /** La destinazione è un branch protetto: un push diretto va confermato. */
  shielded: boolean;
  /** Il branch remoto era stato eliminato: il push lo ricrea. */
  recreates: boolean;
}

/** Ciò che impedisce insieme push e pull. */
function blocked({ branch, head, hasRemote, pending }: RepoStatus): string | null {
  if (!hasRemote) return 'Il repository non ha un remoto';
  if (branch === null) return 'Nessun branch attivo: creane uno, o passa a uno che esiste';
  if (head === null) return 'Il branch non ha ancora commit';
  return pending ? `C’è un ${pending} in sospeso: prima va concluso` : null;
}

/** replaced: che cosa c'è sul remoto, quando è già stato letto. Vale solo se parla del commit attuale. */
export function pushState(status: RepoStatus, info: BranchInfo | undefined, replaced: Replaced | null): PushState {
  const { branch, ahead, behind, integration } = status;
  const state: PushState = { kind: 'push', label: 'Push', count: ahead, why: blocked(status), destination: null, shielded: false, recreates: false };
  if (state.why !== null || branch === null) return { ...state, count: branch === null ? 0 : ahead };
  // Che cosa segue davvero il branch lo dicono i branch, che arrivano un momento dopo lo stato.
  if (!info) return { ...state, why: 'Lettura del branch in corso' };
  if (info.upstream === null || info.gone) {
    // Il remoto lo sceglie il server, con la regola del push vero.
    const destination = info.upstream !== null ? refName(info.upstream) : status.remote === undefined ? null : `${status.remote}/${branch}`;
    if (destination === null) return { ...state, kind: 'publish', label: 'Pubblica', count: 0, why: 'Ci sono più remoti e nessuno si chiama origin: scegli dal terminale quale seguire, con git branch --set-upstream-to' };
    return { ...state, kind: 'publish', label: 'Pubblica', count: 0, destination, shielded: isShielded(info.upstream === null ? branch : shortRef(info.upstream), integration), recreates: info.gone };
  }
  const destination = refName(info.upstream);
  const target = shortRef(info.upstream);
  const shielded = isShielded(target, integration) || isShielded(branch, integration);
  const known = { ...state, destination, shielded };
  if (!ahead) return { ...known, why: behind ? `Non c’è nulla da inviare: ${destination} ha ${plural(behind, 'commit in più', 'commit in più')}` : `Non c’è nulla da inviare: ${destination} ha già tutti i commit` };
  if (!behind) return known;
  if (shielded) return { ...known, kind: 'force', label: 'Push forzato…', count: 0, why: `Su ${isShielded(target, integration) ? target : branch} il push forzato non è permesso: riporta qui i commit del remoto, oppure sposta i tuoi su un altro branch` };
  if (replaced === null || replaced.sha !== status.head) return { ...known, why: 'Controllo che cosa c’è sul remoto' };
  return replaced.integrated ? { ...known, kind: 'force', label: 'Push forzato…', count: 0 } : { ...known, kind: 'diverged' };
}

export function pullState(status: RepoStatus, info: BranchInfo | undefined): { count: number; why: string | null } {
  const why = blocked(status) ?? (status.upstream === null ? 'Il branch non segue un branch remoto: non c’è nulla da ricevere' : info?.gone ? 'Il branch remoto è stato eliminato' : null);
  return { count: status.behind, why };
}
