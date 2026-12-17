import type { RepoId } from '../../shared/api';

/**
 * L'ultima lettura di ogni repository, da riusare finché nulla la smentisce. Il tempo si conta a turni: una lettura vale se è
 * cominciata dopo l'ultimo cambiamento segnalato.
 */
export class Memory<T extends { turn: number }> {
  private readonly kept = new Map<RepoId, T>();
  private readonly touched = new Map<RepoId, number>();
  private turn = 0;

  /** Ciò che si sa di questi repository non vale più; chi comincia a leggere adesso vede già il cambiamento. Restituisce il turno da usare per conservare. */
  touch(ids: readonly RepoId[]): number {
    this.turn++;
    for (const id of ids) this.touched.set(id, this.turn);
    return this.turn;
  }
  /** ids: anche altri repository i cui cambiamenti la smentiscono. */
  peek(id: RepoId, ids: readonly RepoId[] = [id]): T | null {
    const kept = this.kept.get(id);
    return kept && ids.every((other) => kept.turn >= (this.touched.get(other) ?? 0)) ? kept : null;
  }
  /** L'ultima lettura di ognuno, anche se smentita. */
  all(): ReadonlyMap<RepoId, T> { return this.kept; }
  /** Una lettura lenta non prende il posto di una cominciata dopo. */
  keep(id: RepoId, entry: T): void { if (entry.turn >= (this.kept.get(id)?.turn ?? 0)) this.kept.set(id, entry); }
  /** Dimentica chi non è più nell'elenco. */
  retain(present: ReadonlySet<RepoId>): void { for (const id of this.kept.keys()) if (!present.has(id)) this.kept.delete(id); }
}
