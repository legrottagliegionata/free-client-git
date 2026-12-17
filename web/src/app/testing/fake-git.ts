import type { BranchInfo, Commit, CommitDetail, CommitFile, DiffView, LogPage } from '../../../../shared/api';
import { ApiError, type DiffSource, type LogQuery } from '../core/api';
import { FakeApi } from './fake-api';

export const sha = (n: number | string) => String(n).padStart(8, '0').padEnd(40, '0');
export const commit = (n: number, over: Partial<Commit> = {}): Commit => ({ sha: sha(n), parents: n > 1 ? [sha(n - 1)] : [], author: 'Giulia Leone', date: 1_700_000_000 + n * 60, refs: [], subject: `commit ${n}`, ...over });
/** Una storia lineare di tanti commit, dal più recente. */
export const history = (count: number): Commit[] => Array.from({ length: count }, (_, n) => commit(count - n, n ? {} : { refs: ['HEAD', 'refs/heads/develop'] }));
export const file = (path: string, over: Partial<CommitFile> = {}): CommitFile => ({ code: 'M', path, added: 1, removed: 1, ...over });
export const diffOf = (...lines: string[]): DiffView => ({ digest: lines.join('\n'), binary: false, truncated: false, hunkable: true, header: '', hunks: lines.length ? [{ header: '@@ -1 +1 @@', lines }] : [] });

/** FakeApi con un repository da guardare: grafo, commit e differenze. Si possono trattenere con hold('log'), hold('commit:<sha>') e hold('diff:<percorso>'). */
export class FakeGit extends FakeApi {
  /** Commit per riferimento; '' per tutti i branch. */
  logs = new Map<string, Commit[]>([['', []]]);
  refs = ['refs/heads/develop'];
  version = 'v1';
  trunk: string | null = null;
  shallow = false;
  asked: LogQuery[] = [];
  files = new Map<string, CommitFile[]>();
  details = new Map<string, Partial<CommitDetail>>();
  diffs = new Map<string, DiffView>();
  diffed: { path: string; old?: string; source: DiffSource }[] = [];
  branchList: BranchInfo[] = [];

  override async log(ws: string, repo: string, o: LogQuery = {}): Promise<LogPage> {
    this.asked.push(o);
    const [commits, version] = [this.logs.get(o.ref ?? ''), this.version];
    await this.enter('log');
    this.known(ws, repo);
    if (!commits) throw new ApiError('Riferimento non valido', 400, 'invalid');
    if (o.known === version) return { commits: [], more: false, version, shallow: this.shallow, unchanged: true };
    const [skip, limit] = [o.skip ?? 0, o.limit ?? 300];
    return structuredClone({ commits: commits.slice(skip, skip + limit), more: commits.length > skip + limit, version, shallow: this.shallow, ...(skip ? {} : { refs: this.refs, trunk: this.trunk }) });
  }

  override async commit(_ws: string, _repo: string, id: string): Promise<CommitDetail> {
    await this.enter(`commit:${id}`);
    const found = [...this.logs.values()].flat().find((c) => c.sha === id);
    const author = { name: found?.author ?? 'Ignoto', email: 'giulia@example.com', date: found?.date ?? 0 };
    return structuredClone({ sha: id, parents: found?.parents ?? [], refs: found?.refs ?? [], author, committer: author, body: found?.subject ?? 'vecchio', files: this.files.get(id) ?? [file(`${Number(id.slice(0, 8))}.txt`)], ...this.details.get(id) });
  }

  override async diff(_ws: string, _repo: string, what: { path: string; old?: string }, source: DiffSource): Promise<DiffView> {
    this.diffed.push({ ...what, source });
    const answer = structuredClone(this.diffs.get(what.path) ?? diffOf(`+contenuto di ${what.path}`));
    await this.enter(`diff:${what.path}`);
    return answer;
  }

  override async branches(): Promise<BranchInfo[]> { await this.enter('branches'); return structuredClone(this.branchList); }
}
