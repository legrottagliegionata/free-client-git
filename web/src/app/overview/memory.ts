import { inject, Service, signal } from '@angular/core';
import type { RepoId } from '../../../../shared/api';
import { Api } from '../core/api';

/** Ciò che la panoramica ritrova quando si torna dalla tab di un repository, ma non dopo un riavvio. */
@Service()
export class OverviewMemory {
  private readonly api = inject(Api);
  readonly selection = signal<ReadonlyMap<string, ReadonlySet<RepoId>>>(new Map());
  readonly scroll = new Map<string, number>();
  private readonly subjects = new Map<string, Promise<string>>();

  select(ws: string, repos: ReadonlySet<RepoId>): void { this.selection.update((all) => new Map(all).set(ws, repos)); }

  /** Titolo di un commit; vuoto se non si legge. Un commit non cambia, quindi si legge una volta sola. */
  subject(ws: string, repo: RepoId, sha: string): Promise<string> {
    const known = this.subjects.get(sha);
    if (known) return known;
    const reading = this.api.commit(ws, repo, sha).then(({ body }) => body.split('\n', 1)[0]!, () => { this.subjects.delete(sha); return ''; });
    this.subjects.set(sha, reading);
    return reading;
  }
}
