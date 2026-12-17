import type { BranchInfo, Replaced, RepoStatus } from '../../../../shared/api';
import { PROTECTED_NAMES } from '../../../../shared/protected';
import { shortRef } from '../core/branch-state';
import { plural } from '../core/repos';
import { refName } from './labels';

export const isShielded = (name: string, integration: string | null): boolean => PROTECTED_NAMES.has(name) || (integration !== null && shortRef(integration) === name);

export interface PushState {
  /** force, diverged e rewritten: si veda standing. Con gli ultimi due premendo si spiega, e non parte nulla. */
  kind: 'push' | 'publish' | 'force' | 'diverged' | 'rewritten';
  label: string; count: number;
  /** Perché non si può premere. */
  why: string | null;
  /** "origin/x": dove andrebbe. Il server la ricontrolla prima di inviare. */
  destination: string | null;
  /** La destinazione è un branch protetto: un push diretto va confermato. */
  shielded: boolean;
  /** Il branch remoto era stato eliminato: il push lo ricrea. */
  recreates: boolean;
  /** Prima si chiede conferma, con l'avviso del server e i commit. */
  asks: boolean;
  /** L'avviso del server, che lo ricontrolla prima di inviare; null: non c'è nulla da dire. undefined: non si è ancora letto. */
  warning: string | null | undefined;
}

const CHECKING = 'Controllo che cosa c’è sul remoto';

/** Ciò che impedisce insieme push e pull. */
function blocked({ branch, head, hasRemote, pending }: RepoStatus): string | null {
  if (!hasRemote) return 'Il repository non ha un remoto';
  // Prima di tutto: durante un rebase HEAD è staccato, ma non serve un branch, serve concluderlo.
  if (pending) return `C’è un ${pending} in sospeso: prima va concluso`;
  if (branch === null) return 'Nessun branch attivo: creane uno, o passa a uno che esiste';
  return head === null ? 'Il branch non ha ancora commit' : null;
}

/** plan: che cosa c'è sul remoto, quando è già stato letto. Vale solo se parla del commit attuale. unreadable: non si riesce a leggere. */
export function pushState(status: RepoStatus, info: BranchInfo | undefined, plan: Replaced | null, unreadable = false): PushState {
  const { branch, ahead, behind, integration } = status;
  const state: PushState = { kind: 'push', label: 'Push', count: ahead, why: blocked(status), destination: null, shielded: false, recreates: false, asks: false, warning: undefined };
  const replaced = plan?.sha === status.head ? plan : null;
  if (state.why !== null || branch === null) return { ...state, count: branch === null ? 0 : ahead };
  // Che cosa segue davvero il branch lo dicono i branch, che arrivano un momento dopo lo stato.
  if (!info) return { ...state, why: 'Lettura del branch in corso' };
  if (info.upstream === null || info.gone) {
    // Il remoto lo sceglie il server, con la regola del push vero.
    const destination = info.upstream !== null ? refName(info.upstream) : status.remote === undefined ? null : `${status.remote}/${branch}`;
    if (destination === null) return { ...state, kind: 'publish', label: 'Pubblica', count: 0, why: 'Ci sono più remoti e nessuno si chiama origin: scegli dal terminale quale seguire, con git branch --set-upstream-to' };
    const known = { ...state, kind: 'publish' as const, label: 'Pubblica', count: 0, destination, shielded: isShielded(info.upstream === null ? branch : shortRef(info.upstream), integration), recreates: info.gone };
    // Se sul remoto un branch con quel nome c'è già, "Pubblica" prometterebbe di crearlo.
    if (!replaced) return { ...known, asks: true, why: unreadable ? null : CHECKING };
    const exists = replaced.remoteSha !== null;
    return { ...known, ...(exists ? { kind: 'push' as const, label: 'Push' } : {}), count: replaced.total.added, asks: exists || known.recreates || known.shielded, warning: replaced.warning };
  }
  const destination = refName(info.upstream);
  const target = shortRef(info.upstream);
  const shielded = isShielded(target, integration) || isShielded(branch, integration);
  const asks = shielded || target !== branch;
  const known = { ...state, destination, shielded, asks, warning: asks ? replaced?.warning : null };
  if (!ahead) return { ...known, why: behind ? `Non c’è nulla da inviare: ${destination} ha ${plural(behind, 'commit in più', 'commit in più')}` : `Non c’è nulla da inviare: ${destination} ha già tutti i commit` };
  if (!behind) return known;
  if (shielded) return { ...known, kind: 'force', label: 'Push forzato…', count: 0, why: `Su ${isShielded(target, integration) ? target : branch} il push forzato non è permesso: riporta qui i commit del remoto, oppure sposta i tuoi su un altro branch` };
  if (!replaced) return { ...known, why: CHECKING };
  const kind = standing(replaced);
  return { ...known, kind, ...(kind === 'force' ? { label: 'Push forzato…' } : {}), count: kind === 'diverged' ? ahead : 0 };
}

/**
 * Che cosa si può fare quando il branch e il suo remoto hanno commit diversi. force: tutto ciò che il remoto perderebbe l'utente lo ha già
 * riscritto o tolto qui; rewritten: il remoto ha già tutto ciò che c'è qui, quindi ci si può allineare senza perdere nulla.
 */
export function standing({ integrated, total }: Replaced): 'force' | 'diverged' | 'rewritten' {
  return integrated && !total.lost ? 'force' : total.unsent ? 'diverged' : 'rewritten';
}

const inWords = new Intl.ListFormat('it');

/** Di chi è il lavoro che il branch non ha. addresses: anche con l'indirizzo, che è ciò da cui si riconosce. */
export function ownersOf({ commits }: Replaced, addresses = false): string {
  const others = commits.flatMap(({ lost }) => (lost && lost.why !== 'unseen' ? [lost] : []));
  return inWords.format(new Set(others.map(({ name, email }) => (addresses && name && email ? `${name} (${email})` : name || email))));
}

const MAX_NAMES = 3;
/** Perché il push non è partito: che cosa ha il remoto che qui manca, e che cosa c'è solo qui. */
export function whyNotSent(plan: Replaced): { text: string; command?: string } {
  const { destination, commits, added, total } = plan;
  if (standing(plan) === 'rewritten') {
    return {
      text: `${destination} ha già tutto ciò che c’è qui, con altri commit. Il tuo branch è rimasto indietro: per allinearlo senza perdere nulla, dal terminale:`,
      command: `git reset --keep ${destination}`,
    };
  }
  const unseen = commits.filter((c) => c.lost?.why === 'unseen').length;
  const others = total.lost - unseen;
  const parts = [
    ...(others ? [`${others === 1 ? 'un' : others} commit con lavoro di ${ownersOf(plan) || 'altre persone'}`] : []),
    ...(unseen ? [unseen === 1 ? 'un tuo commit mai passato da questo branch' : `${unseen} tuoi commit mai passati da questo branch`] : []),
  ];
  const there = parts.length ? `ha ${inWords.format(parts)}${parts.length > 1 ? ',' : ''} che il tuo branch non ha` : 'ha già alcuni cambiamenti di qui, con altri commit';
  const names = added.filter((c) => c.unsent).slice(0, MAX_NAMES).map((c) => `«${c.subject}»`);
  const more = total.unsent - names.length;
  const here = `Sul remoto adesso non ${total.unsent === 1 ? 'c’è' : 'ci sono'} ${inWords.format(more ? [...names, `altri ${more}`] : names)}, che ${total.unsent === 1 ? 'è' : 'sono'} solo qui`;
  return { text: `${destination} ${there}. ${here}. Il push non è partito: prima porta qui i commit del remoto, oppure sostituiscili apposta.` };
}

/** renamed: i commit arrivano da un branch remoto con un altro nome. */
export function pullState(status: RepoStatus, info: BranchInfo | undefined): { count: number; why: string | null; renamed: boolean } {
  const why = blocked(status) ?? (status.upstream === null ? 'Il branch non segue un branch remoto: non c’è nulla da ricevere' : info?.gone ? 'Il branch remoto è stato eliminato' : null);
  return { count: status.behind, why, renamed: status.upstream !== null && status.upstream.slice(status.upstream.indexOf('/') + 1) !== status.branch };
}
