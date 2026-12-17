import { shortBranch } from '../core/repos';

export type LabelKind = 'head' | 'branch' | 'remote' | 'tag';
/** Etichetta di un commit. text: nome accorciato; quello intero è in about, e in full. remotes: branch remoti con lo stesso nome fermi sullo stesso commit, che non ne hanno una propria. */
export interface Label { kind: LabelKind; text: string; full: string; current: boolean; remotes: readonly string[]; about: string }

const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/';
const TAGS = 'refs/tags/';

/** Nome di un branch o di un tag senza il percorso dei riferimenti: di uno remoto resta anche il remoto. */
export const refName = (ref: string): string => ref.replace(/^refs\/(?:heads|remotes|tags)\//, '');
/** Nome di un branch remoto come sta in un'etichetta: la nuvola dice già che è remoto, quindi il suo nome serve solo se non è quello solito. */
function remoteName(ref: string): string {
  const [remote] = refName(ref).split('/', 1);
  const name = shortBranch(branchName(ref));
  return remote === 'origin' ? name : `${remote}/${name}`;
}
/** Nome di un branch remoto senza il remoto. */
export const branchName = (ref: string): string => (ref.startsWith(REMOTES) ? ref.slice(REMOTES.length).replace(/^[^/]*\//, '') : refName(ref));

/**
 * Le etichette di un commit: prima quella di HEAD, poi branch locali, remoti e tag. branch è quello corrente, o null se HEAD è staccato.
 */
export function labelsOf(refs: readonly string[], branch: string | null): Label[] {
  const remotes = refs.filter((r) => r.startsWith(REMOTES) && !r.endsWith('/HEAD'));
  const locals = refs.filter((r) => r.startsWith(HEADS)).map(refName);
  const labels: Label[] = [];
  if (refs.includes('HEAD') && branch === null) labels.push({ kind: 'head', text: 'HEAD', full: 'HEAD', current: true, remotes: [], about: 'HEAD staccato: nessun branch attivo' });
  for (const name of locals.toSorted((a, b) => Number(b === branch) - Number(a === branch))) {
    const same = remotes.filter((r) => branchName(r) === name).map(refName);
    const about = [`${name === branch ? 'Branch attivo' : 'Branch locale'} ${name}`, ...same.map((r) => `Anche sul remoto: ${r}`)].join('\n');
    labels.push({ kind: 'branch', text: shortBranch(name), full: name, current: name === branch, remotes: same, about });
  }
  for (const ref of remotes) if (!locals.includes(branchName(ref))) labels.push({ kind: 'remote', text: remoteName(ref), full: refName(ref), current: false, remotes: [], about: `Branch remoto ${refName(ref)}` });
  for (const ref of refs) if (ref.startsWith(TAGS)) labels.push({ kind: 'tag', text: refName(ref), full: refName(ref), current: false, remotes: [], about: `Tag ${refName(ref)}` });
  return labels;
}

// Misure dell'etichetta in styles.css: carattere di 11,5 px, icone di 12.
const CHAR = 6.7;
const FRAME = 31;
const CLOUD = 16;
const GAP = 6;
const MORE = 30;
/** Oltre questa larghezza un'etichetta si accorcia: vale anche in graph.ts. */
const WIDEST = 230;

/** Quante etichette entrano in questo spazio. La prima c'è sempre: se è troppo lunga si accorcia lei. */
export function fitLabels(labels: readonly Label[], room: number): number {
  const widths = labels.map((l) => Math.min(WIDEST, l.text.length * CHAR + FRAME + (l.remotes.length ? CLOUD : 0)) + GAP);
  if (widths.reduce((sum, w) => sum + w, 0) <= room) return labels.length;
  let left = room - MORE;
  let count = 0;
  for (const width of widths) { left -= width; if (left < 0) break; count++; }
  return Math.max(1, count);
}
