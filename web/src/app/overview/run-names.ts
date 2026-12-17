import type { GroupAction } from '../../../../shared/api';
import { plural } from '../core/repos';
import type { FoundJob, GroupRun } from '../core/runs';
import type { IconName } from '../ui/icon';

interface Words {
  name: string; icon: IconName; ready: string; none: string; empty: string; direction: string;
  confirm(branches: string, repositories: string): string;
}
export const WORDS: Record<GroupAction, Words> = {
  fetch: { name: 'Fetch', icon: 'sync', ready: '', none: 'Nessun repository da aggiornare', empty: 'Nessuno di questi repository ha un remoto.', direction: '', confirm: () => '' },
  pull: {
    name: 'Pull', icon: 'down', ready: 'Da aggiornare', none: 'Niente da ricevere', empty: 'Nessuno di questi repository è su un branch che si può aggiornare.', direction: 'Da',
    confirm: (branches, repositories) => `Aggiorna ${branches} in ${repositories}`,
  },
  push: {
    name: 'Push', icon: 'up', ready: 'Da inviare', none: 'Niente da inviare', empty: 'Non ci sono branch con commit da inviare.', direction: 'Verso',
    confirm: (branches, repositories) => `Invia ${branches} in ${repositories}`,
  },
};
export const UNKNOWN = 'esito non noto';

const KINDS: Record<string, string> = {
  fetch: 'Fetch', pull: 'Pull', push: 'Push', forcePush: 'Push forzato',
  commit: 'Commit', stage: 'Stage', unstage: 'Stage', hunk: 'Stage', createBranch: 'Nuovo branch', switch: 'Cambio di branch', mergetool: 'Strumento di merge',
};

const inRepositories = (count: number) => plural(count, 'repository', 'repository');

/** Nome di un'operazione trovata sul server: "Push di 1 repository". */
export const jobName = ({ info }: FoundJob): string => `${KINDS[info.kind] ?? 'Operazione'} di ${inRepositories(info.repos.length)}`;
/** Com'è finita, se il server lo ricorda. */
const jobOutcome = ({ info: { outcome } }: FoundJob): string => (!outcome || outcome.check ? UNKNOWN : outcome.ok ? 'riuscito' : outcome.code === 'cancelled' ? 'annullato' : 'non riuscito');
export const jobState = (job: FoundJob): string => (job.ended ? `${jobName(job)}: ${jobOutcome(job)}` : jobName(job));

export const runTitle = (run: GroupRun): string => `${WORDS[run.action].name} · ${run.scope || inRepositories(new Set(run.rows.map((r) => r.target.repo)).size)}`;

/** "2 riusciti, 1 non riuscito". */
export function outcomeText(run: GroupRun): string {
  const { ok, failed, cancelled, silent } = run.outcomes();
  return [
    ok ? plural(ok, 'riuscito', 'riusciti') : '', failed ? plural(failed, 'non riuscito', 'non riusciti') : '',
    cancelled ? plural(cancelled, 'annullato', 'annullati') : '', silent ? `${silent} senza esito` : '',
  ].filter(Boolean).join(', ');
}

/** Nome e avanzamento di un'azione nella barra di stato: "Push: 1 di 2", poi l'esito. */
export function runName(run: GroupRun): string {
  const { failed, silent } = run.outcomes();
  const { name } = WORDS[run.action];
  if (run.refused()) return `${name}: non è partito`;
  if (!run.ended()) return `${name}: ${run.results().size} di ${run.rows.length}`;
  if (failed) return `${name}: ${plural(failed, 'non riuscito', 'non riusciti')}`;
  return run.unknown() ? `${name}: ${UNKNOWN}` : silent ? `${name}: ${silent} senza esito` : `${name} finito`;
}
