import type { Workspace } from '../../../../shared/api';

/** Solo ciò che l'utente ha cambiato. In integration null toglie la scelta manuale. */
export interface WorkspaceEdit {
  name?: string;
  roots?: string[];
  excluded?: string[];
  order?: string[];
  ticketPattern?: string;
  autoFetchMinutes?: number | null;
  integration?: Record<string, string | null>;
}
export type EditField = keyof WorkspaceEdit;

export const FIELD_NAMES: Record<EditField, string> = {
  name: 'nome', roots: 'cartelle', excluded: 'repository esclusi', order: 'ordine', ticketPattern: 'espressione dei ticket',
  autoFetchMinutes: 'fetch periodico', integration: 'branch di integrazione',
};

/** Un'altra finestra ha cambiato gli stessi campi dopo che questa li aveva letti. */
export class EditConflict extends Error {
  constructor(readonly fields: EditField[], readonly fresh: Workspace) {
    super(`Nel frattempo un'altra finestra ha cambiato: ${fields.map((f) => FIELD_NAMES[f]).join(', ')}.`);
    this.name = 'EditConflict';
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Riporta le modifiche sul workspace appena riletto: i campi non toccati, compresi quelli che l'interfaccia non mostra, restano i suoi. */
export function applyEdit(fresh: Workspace, base: Workspace, edit: WorkspaceEdit): Workspace {
  const { integration, ...plain } = edit;
  const conflicts = (Object.keys(plain) as (keyof typeof plain)[]).filter((f) => !same(fresh[f], base[f]) && !same(fresh[f], edit[f])) as EditField[];
  const choices = { ...fresh.integration };
  for (const [path, ref] of Object.entries(integration ?? {})) {
    const now = fresh.integration[path];
    if (!same(now, base.integration[path]) && !same(now, ref) && !conflicts.includes('integration')) conflicts.push('integration');
    if (ref === null) delete choices[path];
    else choices[path] = ref;
  }
  if (conflicts.length) throw new EditConflict(conflicts, fresh);
  return { ...fresh, ...plain, integration: choices };
}

/** Il server risolverebbe un percorso relativo, o con ~, dalla propria cartella: meglio dirlo subito. */
export const isAbsolutePath = (path: string) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
