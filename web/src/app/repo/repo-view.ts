import { computed, effect, inject, Service, signal } from '@angular/core';
import type { BranchInfo, CommitDetail, DiffView, RepoId, RepoStatus } from '../../../../shared/api';
import { Api } from '../core/api';
import { Reader } from '../core/reader';
import { Store } from '../core/store';
import { CommitLog, type LogRow } from './commit-log';
import { changedFiles, commitFiles, type FileItem } from './files';

export type Panel = 'changes' | 'commit';
/** Attesa prima di leggere un commit mentre si tiene premuta una freccia. */
const HURRY_MS = 120;
/** Quante pagine cercare un commit che non è ancora nel grafo. */
const SEARCH_PAGES = 10;

/** Ciò che mostra la tab di un repository. Resta in memoria finché la tab è aperta: tornandoci si ritrovano commit, file e posizione. */
export class RepoView {
  readonly log: CommitLog;
  readonly detail = new Reader<CommitDetail>();
  readonly diff = new Reader<DiffView>();
  readonly branches = new Reader<BranchInfo[]>();
  /** Commit scelto. Può non essere nel grafo, se è più vecchio di ciò che si è letto. */
  readonly selected = signal<string | null>(null);
  /** null finché non si sa se ci sono modifiche. */
  readonly panel = signal<Panel | null>(null);
  /** Posizione del grafo quando la tab non si vede. */
  scroll = 0;
  started = false;

  private readonly status = signal<RepoStatus | null>(null);
  private readonly chosen = signal<{ changes: string | null; commit: string | null }>({ changes: null, commit: null });
  /** Il repository non ha ancora nessun commit. */
  readonly unborn = computed(() => this.status()?.head === null && this.status()?.error === undefined);
  readonly changes = computed(() => changedFiles(this.status()?.files ?? []));
  readonly files = computed<FileItem[]>(() => { const detail = this.detail.value(); return detail ? commitFiles(detail.sha, detail.files) : []; });
  private readonly listed = computed(() => (this.panel() === 'changes' ? [...this.changes().unstaged, ...this.changes().staged] : this.files()));
  /** File di cui si vedono le differenze: quello scelto, se c'è ancora, o il primo. */
  readonly file = computed<FileItem | null>(() => {
    const panel = this.panel();
    if (panel === null) return null;
    const key = this.chosen()[panel];
    return this.listed().find((f) => f.key === key) ?? this.listed()[0] ?? null;
  }, { equal: (a, b) => a?.key === b?.key && a?.letter === b?.letter && JSON.stringify(a?.source) === JSON.stringify(b?.source) });

  constructor(private readonly api: Api, private readonly ws: string, readonly repo: RepoId) {
    this.log = new CommitLog((query, signal) => api.log(ws, repo, query, signal));
    this.log.replacing = (next) => this.replacing(next);
  }

  /** Posizione della vista: la tiene ferma il grafo, quando c'è. */
  anchor: ((next: readonly LogRow[]) => void) | null = null;

  private replacing(next: readonly LogRow[]): void {
    this.anchor?.(next);
    const sha = this.selected();
    // Il commit scelto era nel grafo e non c'è più, per esempio dopo un amend: si passa a quello attuale.
    if (this.log.loaded() && this.log.indexOf(sha) >= 0 && !next.some((r) => r.commit.sha === sha)) {
      const now = next.find((r) => r.commit.refs.includes('HEAD'))?.commit.sha;
      if (now !== undefined) this.pick(now);
    }
  }

  follow(status: RepoStatus | null): void {
    this.status.set(status);
    if (status && this.panel() === null) this.panel.set(status.files.length || status.head === null ? 'changes' : 'commit');
  }

  /** Sceglie un commit senza cambiare pannello. hurry: se ne stanno scorrendo molti. */
  pick(sha: string, hurry = false): void {
    if (sha === this.selected() && (this.detail.value()?.sha === sha || this.detail.busy())) return;
    this.selected.set(sha);
    void this.detail.read((signal) => this.api.commit(this.ws, this.repo, sha, signal), { wait: hurry ? HURRY_MS : 0 });
  }

  /** Sceglie un commit e ne mostra i dettagli. */
  show(sha: string, hurry = false): void {
    this.pick(sha, hurry);
    this.panel.set('commit');
  }

  retryDetail(): void {
    const sha = this.selected();
    if (sha !== null) void this.detail.read((signal) => this.api.commit(this.ws, this.repo, sha, signal));
  }

  /** Mostra un commit anche se il grafo non ci è ancora arrivato. Vero se alla fine c'è. */
  async reach(sha: string): Promise<boolean> {
    this.show(sha);
    for (let page = 0; page < SEARCH_PAGES && this.log.indexOf(sha) < 0 && this.log.more() && this.selected() === sha; page++) {
      const before = this.log.rows().length;
      await this.log.next();
      if (this.log.rows().length === before) break;
    }
    return this.selected() === sha && this.log.indexOf(sha) >= 0;
  }

  choose(key: string): void {
    const panel = this.panel();
    if (panel) this.chosen.update((all) => ({ ...all, [panel]: key }));
  }

  /** again: lo stesso file, che nel frattempo può essere cambiato. */
  readDiff(again = false): void {
    const file = this.file();
    if (!file) { this.diff.clear(); return; }
    const { path, old, source } = file;
    void this.diff.read((signal) => this.api.diff(this.ws, this.repo, old === undefined ? { path } : { path, old }, source, signal),
      // Se è ancora in corso la prima lettura, ciò che si vede può essere di un altro file.
      { keep: again && !this.diff.busy(), same: (a, b) => a.digest === b.digest && a.hunkable === b.hunkable });
  }

  readBranches(): void { void this.branches.read((signal) => this.api.branches(this.ws, this.repo, signal), { keep: true }); }

  /** La tab non si vede più: le risposte in arrivo non servono. */
  leave(): void {
    this.log.stop();
    this.detail.stop();
    this.diff.stop();
    this.branches.stop();
  }
}

/** Le viste delle tab aperte, di tutti i workspace. */
@Service()
export class RepoViews {
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  private readonly views = new Map<string, RepoView>();

  constructor() {
    effect(() => {
      const ws = this.store.active()?.id;
      const open = new Set(this.store.tabs().map((id) => `${ws} ${id}`));
      if (this.store.loaded()) for (const key of this.views.keys()) if (key.startsWith(`${ws} `) && !open.has(key)) { this.views.get(key)!.leave(); this.views.delete(key); }
    });
  }

  of(ws: string, repo: RepoId): RepoView {
    const key = `${ws} ${repo}`;
    let view = this.views.get(key);
    if (!view) this.views.set(key, view = new RepoView(this.api, ws, repo));
    return view;
  }
}
