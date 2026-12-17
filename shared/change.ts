import type { ChangeKind } from './api';

const [FILES, HISTORY, BRANCHES, LIST] = [1, 2, 4, 8];
/** Dal più ristretto al più ampio: ognuno è l'insieme delle parti che può toccare. */
const PARTS: [ChangeKind, number][] = [['index', FILES], ['tags', HISTORY], ['shared', HISTORY | BRANCHES], ['refs', FILES | HISTORY | BRANCHES], ['worktrees', FILES | HISTORY | BRANCHES | LIST]];
const partsOf = (what: ChangeKind) => PARTS.find(([kind]) => kind === what)![1];

/** Possono essere cambiati l'indice, HEAD o i file di quella cartella: serve git status. */
export const touchesFiles = (what: ChangeKind): boolean => (partsOf(what) & FILES) !== 0;
/** Possono essere cambiati i branch, e quindi i ticket. */
export const touchesBranches = (what: ChangeKind): boolean => (partsOf(what) & BRANCHES) !== 0;
/** Può essere cambiato ciò che mostra il grafo. */
export const touchesHistory = (what: ChangeKind): boolean => (partsOf(what) & HISTORY) !== 0;

/** Il più ristretto che comprende entrambi. */
export function both(a: ChangeKind | undefined, b: ChangeKind): ChangeKind {
  if (a === undefined) return b;
  const parts = partsOf(a) | partsOf(b);
  return PARTS.find(([, all]) => (all & parts) === parts)![0];
}
