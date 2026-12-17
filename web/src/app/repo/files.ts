import type { CommitFile, FileChange } from '../../../../shared/api';
import type { DiffSource } from '../core/api';
import type { Tone } from '../ui/badge';

/** Un file di cui si possono vedere le differenze. */
export interface FileItem {
  key: string; path: string; old?: string;
  source: DiffSource;
  letter: string; tone: Tone; word: string;
  added: number | null; removed: number | null; // null: non si sa, o è binario
  /** Di un file modificato: com'era quando si è letto l'elenco. */
  mark?: string;
}

const CODES: Record<string, { letter: string; tone: Tone; word: string }> = {
  M: { letter: 'M', tone: 'mod', word: 'modificato' },
  A: { letter: 'N', tone: 'up', word: 'nuovo' },
  '?': { letter: 'N', tone: 'up', word: 'nuovo, non ancora tracciato' },
  D: { letter: 'E', tone: 'bad', word: 'eliminato' },
  R: { letter: 'R', tone: 'down', word: 'rinominato' },
  C: { letter: 'C', tone: 'down', word: 'copiato' },
  T: { letter: 'T', tone: 'mod', word: 'tipo cambiato' },
  conflict: { letter: '!', tone: 'bad', word: 'in conflitto' },
};
const look = (code: string) => CODES[code] ?? { letter: code, tone: 'neutral' as const, word: 'cambiato' };

export function commitFiles(sha: string, files: readonly CommitFile[]): FileItem[] {
  return files.map(({ code, path, old, added, removed }) => ({ key: path, path, ...(old === undefined ? {} : { old }), source: { sha }, ...look(code), added, removed }));
}

// In un conflitto git scrive un codice per lato: U, o la stessa lettera due volte.
const conflicting = ({ index, worktree }: FileChange) => index === 'U' || worktree === 'U' || (index === worktree && (index === 'A' || index === 'D'));

export interface ChangedFiles { conflicts: FileItem[]; unstaged: FileItem[]; staged: FileItem[] }

/** I file modificati, divisi tra fuori e dentro lo stage: lo stesso file può stare in tutti e due. Quelli in conflitto stanno a parte. */
export function changedFiles(files: readonly FileChange[]): ChangedFiles {
  const item = (file: FileChange, code: string, staged: boolean): FileItem => ({
    key: `${staged ? 'stage' : 'worktree'} ${file.path}`, path: file.path, ...(file.old !== undefined && (code === 'R' || code === 'C') ? { old: file.old } : {}),
    source: { staged }, ...look(code), added: null, removed: null, ...(file.mark === undefined ? {} : { mark: file.mark }),
  });
  return {
    conflicts: files.filter(conflicting).map((f) => item(f, 'conflict', false)),
    unstaged: files.filter((f) => f.worktree !== '.' && !conflicting(f)).map((f) => item(f, f.worktree, false)),
    staged: files.filter((f) => f.index !== '.' && f.index !== '?' && !conflicting(f)).map((f) => item(f, f.index, true)),
  };
}

/** Un repository dentro questo: git ne registrerebbe solo un riferimento, quindi da qui non si mette in stage. */
export const isNested = (file: FileItem): boolean => file.path.endsWith('/');
/** I percorsi da mandare al server: togliere dallo stage una rinomina riguarda tutti e due i nomi. */
export const pathsOf = (files: readonly FileItem[]): string[] => files.flatMap((f) => [f.path, ...(movesWith(f) ?? [])]);
/** Il nome di prima di una rinomina, che si muove con lei. */
export const movesWith = (f: FileItem): [string] | null => (f.old !== undefined && f.letter === 'R' ? [f.old] : null);

/** Nome e cartella di un percorso. Un repository annidato finisce con la barra. */
export function splitPath(path: string): { name: string; folder: string } {
  const at = path.replace(/\/$/, '').lastIndexOf('/');
  return { name: path.slice(at + 1), folder: at < 0 ? '' : path.slice(0, at) };
}
/** La cartella in poco spazio: solo l'ultima, con i puntini se ce ne sono altre sopra. */
export const shortFolder = (folder: string): string => (folder.includes('/') ? `…/${folder.slice(folder.lastIndexOf('/') + 1)}` : folder);

/** Perché un commit non ha file: un merge può averne cambiati rispetto agli altri genitori. */
export const noFiles = (parents: number): string => (parents > 1 ? 'Rispetto al primo genitore questo merge non cambia nessun file.' : 'Questo commit non cambia nessun file.');
