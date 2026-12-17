import type { Operation, Outcome } from '../../../../shared/api';
import { shortRef } from '../core/branch-state';
import { plural } from '../core/repos';
import { remoteWords } from '../overview/remote-words';

export interface Said {
  /** doubt: da controllare. Non si sa com'è finita, o è riuscita con una riserva. */
  tone: 'ok' | 'bad' | 'doubt';
  title: string; text: string;
  /** Che cosa fare adesso. */
  next: string;
  /** Ciò che il remoto ha risposto per spiegare un rifiuto. */
  remote: string;
  files: readonly string[];
  openOutput: boolean;
  retry: boolean; fetch: boolean;
}
export interface About { operation: Operation | null; kind: string; job?: string | null }

/** Nome, e come finisce il suo participio. */
const NAMES: Record<string, string> = {
  commit: 'Commit', fetch: 'Fetch', pull: 'Pull', push: 'Push', forcePush: 'Push forzato', createBranch: 'Nuovo branch', switch: 'Cambio di branch',
  mergetool: 'Strumento esterno', stage: 'Stage', unstage: 'Stage', hunk: 'Stage',
};
type Doing = Pick<About, 'operation' | 'kind'>;
const nameOf = ({ operation, kind }: Doing) => (operation?.op === 'commit' && operation.amend ? 'Correzione' : NAMES[kind] ?? 'Operazione');
const SENDS = new Set(['push', 'forcePush']);
/** Si ripetono dal loro pulsante, che manda ciò che si vede: l'avviso rifarebbe ciò che si vedeva prima. */
const FROM_BUTTON = new Set(['commit', 'hunk']);
const STILL_HERE = 'Il messaggio è ancora qui, e il pulsante del commit è qui sotto.';

/** Che cosa è in corso: "Push su origin/x". */
export function runningText(about: Doing): string {
  const { operation } = about;
  switch (operation?.op) {
    case 'push': case 'forcePush': return `${nameOf(about)}${operation.destination ? ` su ${operation.destination}` : ''}`;
    case 'commit': return operation.amend ? 'Correzione dell’ultimo commit' : 'Commit';
    case 'switch': return `Passaggio a ${shortRef(operation.ref)}`;
    case 'createBranch': return `Creazione di ${operation.name}`;
    case 'mergetool': return 'Strumento esterno aperto';
    default: return nameOf(about);
  }
}

/** Perché non si può cominciare altro finché questa non finisce; vuoto se non c'è, o se è così breve che non vale la pena dirlo. */
export function busyReason(run: (Doing & { slow(): boolean }) | null): string {
  if (!run?.slow()) return '';
  return run.kind === 'mergetool' ? 'Lo strumento esterno è ancora aperto: chiudilo, o interrompilo da qui' : `${runningText(run)} in corso: aspetta che finisca`;
}

/** I file che git non vuole sovrascrivere: uno per riga, rientrati, sotto una riga "error: …:". */
const blockedFiles = (output: string) => [...new Set([...output.matchAll(/^error: .*:\n((?:\t.*(?:\n|$))+)/gm)].flatMap((m) => m[1]!.split('\n').filter(Boolean).map((l) => l.slice(1))))];

const sentence = (text: string) => (text === '' || /[.!?…]$/.test(text) ? text : `${text}.`);

function unknown(about: About): Partial<Said> {
  const next = SENDS.has(about.kind) ? 'Fai fetch per vedere che cosa c’è sul remoto.'
    : about.kind === 'commit' ? 'Controlla gli ultimi commit nel grafo prima di riprovare. Il messaggio è ancora qui.' : 'Controlla lo stato del repository prima di riprovare.';
  return {
    tone: 'doubt', title: `${nameOf(about)}: esito non noto`, next, fetch: SENDS.has(about.kind),
    text: about.job === null ? 'La connessione con GitWorkspaces si è interrotta prima di sapere se è partita.' : 'La connessione si è interrotta e il server non ne sa più nulla.',
  };
}

function failure(about: About, { code, message, files = [] }: Outcome, output: string): Partial<Said> {
  const name = nameOf(about);
  const commit = about.kind === 'commit';
  const text = sentence(message);
  switch (code) {
    case 'locked': return {
      title: 'Un altro programma sta usando questo repository', retry: true, next: commit ? `Aspetta che finisca. ${STILL_HERE}` : 'Aspetta che finisca, poi riprova.',
      text: /potrebbe/.test(message) ? sentence(message.replace(/^Un altro processo git sta usando il repository\.? */, '')) : '',
    };
    case 'diverged': return { title: 'Il branch e il remoto sono divergenti', text, next: 'Da qui il pull fa solo avanzamenti diretti: rebase e merge arriveranno in seguito. Per ora integra i commit dal terminale.' };
    case 'dirty': {
      const files = blockedFiles(output);
      const what = about.kind === 'switch' ? 'Il cambio di branch' : about.kind === 'pull' ? 'Il pull' : 'Passare al branch nuovo';
      return files.length ? { title: `${what} sovrascriverebbe ${plural(files.length, 'file modificato', 'file modificati')}`, files, text: '', next: 'Non è cambiato nulla. Metti al sicuro le modifiche con un commit, uno stash o una copia, poi riprova.' }
        : { title: `${what} sovrascriverebbe le tue modifiche`, text };
    }
    case 'auth': return commit ? { title: 'La firma del commit non è riuscita', text, openOutput: true, next: STILL_HERE } : { title: `${name}: accesso rifiutato`, text, retry: true };
    case 'rejected': return { title: `${name} rifiutato`, text: text.replace(': leggi l\'output di git', ''), fetch: /fetch/.test(message) };
    case 'cancelled': if (files.length) return { title: `${name} ${name === 'Correzione' ? 'interrotta' : 'interrotto'}`, text: text.replace(/^Operazione annullata\. /, ''), files, next: commit ? STILL_HERE : '' };
      return { tone: 'doubt', title: `${name} ${name === 'Correzione' ? 'interrotta' : 'interrotto'}`, text: commit ? 'Non è stato creato nessun commit. Il messaggio è ancora qui.' : text === 'Operazione annullata.' ? '' : text };
    case 'stale': if (files.length) return { title: `File non ${about.kind === 'stage' ? (files.length === 1 ? 'messo in stage' : 'messi in stage') : files.length === 1 ? 'tolto dallo stage' : 'tolti dallo stage'}`, text, files };
      return about.kind === 'hunk' ? { title: 'Blocco non applicato: il file è cambiato nel frattempo', next: 'Le differenze sono già quelle nuove: ricontrolla il blocco e riprova.' } : { title: 'Nel frattempo qualcosa è cambiato', text };
    case 'protected': return { title: 'Push forzato non permesso', text };
    case 'failed': return commit ? { title: name === 'Correzione' ? 'Correzione non riuscita' : 'Commit non riuscito', text: output ? 'Git, o un hook del repository, lo ha rifiutato: il motivo è nell’output.' : text, next: STILL_HERE, openOutput: true }
      : { title: `${name} non riuscito`, text, openOutput: true };
    default: return { title: sentence(message).replace(/\.$/, '') };
  }
}

/** outcome null: non si sa com'è finita. */
export function describeRun(about: About, outcome: Outcome | null, output: string): Said {
  const said: Said = { tone: 'bad', title: '', text: '', next: '', remote: '', files: [], openOutput: false, retry: false, fetch: false };
  if (outcome === null) return { ...said, ...unknown(about) };
  if (outcome.ok && outcome.files) {
    const [title = '', ...rest] = outcome.message.split('. ');
    return { ...said, tone: 'doubt', title, text: sentence(rest.join('. ')), files: outcome.files, next: about.kind === 'commit' ? 'Controllali: se non li volevi, correggi l’ultimo commit.' : '' };
  }
  if (outcome.ok) return { ...said, tone: outcome.check ? 'doubt' : 'ok', title: outcome.message, openOutput: outcome.check === true && output !== '', next: outcome.check ? 'È riuscito, ma leggi com’è andata.' : '' };
  const remote = remoteWords({ ok: false, code: outcome.code, output });
  // Né riuscito né fallito: lo sa solo il remoto.
  if (outcome.check) return { ...said, tone: 'doubt', title: `${nameOf(about)}: esito da controllare`, text: sentence(outcome.message), files: outcome.files ?? [], fetch: SENDS.has(about.kind), remote };
  const found = { ...said, ...failure(about, outcome, output), remote };
  return { ...found, retry: found.retry && !FROM_BUTTON.has(about.kind), openOutput: found.openOutput && output !== '' && remote === '' };
}
