import type { CommitFile, FileChange } from '../../../../shared/api';
import type { DiffSource } from '../core/api';
import type { Tone } from '../ui/badge';

/** Un file di cui si possono vedere le differenze. */
export interface FileItem {
  key: string; path: string; old?: string;
  source: DiffSource;
  letter: string; tone: Tone; word: string;
  added: number | null; removed: number | null; // null: non si sa, o è binario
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

/** I file modificati, divisi tra fuori e dentro lo stage: lo stesso file può stare in tutti e due. */
export function changedFiles(files: readonly FileChange[]): { unstaged: FileItem[]; staged: FileItem[] } {
  const item = (file: FileChange, code: string, staged: boolean): FileItem => ({
    key: `${staged ? 'stage' : 'worktree'} ${file.path}`, path: file.path, ...(file.old !== undefined && (code === 'R' || code === 'C') ? { old: file.old } : {}),
    source: { staged }, ...look(code), added: null, removed: null,
  });
  return {
    unstaged: files.filter((f) => f.worktree !== '.' || conflicting(f)).map((f) => item(f, conflicting(f) ? 'conflict' : f.worktree, false)),
    staged: files.filter((f) => f.index !== '.' && f.index !== '?' && !conflicting(f)).map((f) => item(f, f.index, true)),
  };
}

/** Nome e cartella di un percorso. Un repository annidato finisce con la barra. */
export function splitPath(path: string): { name: string; folder: string } {
  const at = path.replace(/\/$/, '').lastIndexOf('/');
  return { name: path.slice(at + 1), folder: at < 0 ? '' : path.slice(0, at) };
}
/** La cartella in poco spazio: solo l'ultima, con i puntini se ce ne sono altre sopra. */
export const shortFolder = (folder: string): string => (folder.includes('/') ? `…/${folder.slice(folder.lastIndexOf('/') + 1)}` : folder);

/** Perché un commit non ha file: un merge può averne cambiati rispetto agli altri genitori. */
export const noFiles = (parents: number): string => (parents > 1 ? 'Rispetto al primo genitore questo merge non cambia nessun file.' : 'Questo commit non cambia nessun file.');
