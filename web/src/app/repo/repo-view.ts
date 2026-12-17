import { computed, effect, inject, Service, signal } from '@angular/core';
import type { BranchInfo, Commit, CommitDetail, DiffView, FileChange, Replaced, RepoId, RepoStatus, SeenFile } from '../../../../shared/api';
import { Api } from '../core/api';
import { Reader } from '../core/reader';
import { Store } from '../core/store';
import { CommitLog, type LogRow } from './commit-log';
import { changedFiles, commitFiles, movesWith, type FileItem } from './files';

const sameFile = (a: FileItem | null, b: FileItem | null) => a?.key === b?.key && a?.letter === b?.letter && JSON.stringify(a?.source) === JSON.stringify(b?.source);

/** Ciò che un file ha in stage, in una parola; vuoto se niente. */
const stagedPart = (f: FileChange | undefined) => (!f || f.index === '.' || f.index === '?' ? '' : `${f.index} ${f.mark?.split(' ')[1]}`);
const codes = (f: FileChange | undefined) => (f ? f.index + f.worktree : '');

export type Panel = 'changes' | 'commit';
/** Attesa prima di leggere un commit mentre si tiene premuta una freccia. */
const HURRY_MS = 120;
/** Quante pagine cercare un commit che non è ancora nel grafo. */
const SEARCH_PAGES = 10;

/** Ciò che mostra la tab di un repository. Resta in memoria finché la tab è aperta: tornandoci si ritrovano commit, file e posizione. */
export class RepoView {
  readonly log: CommitLog;
  readonly detail = new Reader<CommitDetail>();
  /** Le differenze insieme al file di cui sono: durante il passaggio a un altro file non si scambiano. */
  readonly diff = new Reader<{ file: FileItem; view: DiffView }>();
  readonly branches = new Reader<BranchInfo[]>();
  /** Che cosa cambierebbe sul remoto con un push del branch attivo. */
  readonly outgoing = new Reader<Replaced>();
  /** Commit scelto. Può non essere nel grafo, se è più vecchio di ciò che si è letto. */
  readonly selected = signal<string | null>(null);
  /** null finché non si sa se ci sono modifiche. */
  readonly panel = signal<Panel | null>(null);
  /** Posizione del grafo quando la tab non si vede. */
  scroll = 0;
  started = false;
  /** Il commit da scegliere è l'ultimo del branch mostrato, non quello attuale. */
  fromTip = false;

  private readonly status = signal<RepoStatus | null>(null);
  private readonly chosen = signal<{ changes: string | null; commit: string | null }>({ changes: null, commit: null });
  /** Il repository non ha ancora nessun commit. */
  readonly unborn = computed(() => this.status()?.head === null && this.status()?.error === undefined);
  readonly changes = computed(() => changedFiles(this.status()?.files ?? []));
  private readonly groups = computed(() => { const { conflicts, unstaged, staged } = this.changes(); return [conflicts, unstaged, staged]; });
  /** Il commit scelto come lo conosce il grafo, se c'è. */
  readonly row = computed<Commit | null>(() => this.log.rows()[this.log.indexOf(this.selected())]?.commit ?? null);
  /** I dettagli del commit scelto: mai quelli di un altro, anche mentre i suoi stanno arrivando. */
  readonly shown = computed<CommitDetail | null>(() => { const detail = this.detail.value(); return detail?.sha === this.selected() ? detail : null; });
  /** Dal grafo, che si aggiorna da solo: i dettagli di un commit non si rileggono, ma branch e tag si spostano. */
  readonly refs = computed(() => this.row()?.refs ?? this.shown()?.refs ?? []);
  /** Versione del grafo a cui risalgono i dettagli. */
  private detailVersion: string | null = null;
  readonly files = computed<FileItem[]>(() => { const detail = this.shown(); return detail ? commitFiles(detail.sha, detail.files) : []; });
  private readonly listed = computed(() => (this.panel() === 'changes' ? this.groups().flat() : this.files()));
  /** File di cui si vedono le differenze: quello scelto, se c'è ancora, o il primo. */
  readonly file = computed<FileItem | null>(() => {
    const panel = this.panel();
    if (panel === null) return null;
    const key = this.chosen()[panel];
    return this.listed().find((f) => f.key === key) ?? this.listed()[0] ?? null;
  }, { equal: sameFile });
  private readonly picked = signal<ReadonlySet<string>>(new Set());
  /** I file modificati scelti insieme, tutti dello stesso elenco: c'è sempre almeno quello di cui si vedono le differenze. */
  readonly picks = computed<ReadonlySet<string>>(() => {
    const lead = this.panel() === 'changes' ? this.file()?.key : undefined;
    const group = this.groups().find((g) => g.some((f) => f.key === lead));
    if (lead === undefined || !group) return new Set();
    return this.picked().has(lead) ? new Set(group.map((f) => f.key).filter((key) => this.picked().has(key))) : new Set([lead]);
  });
  /** Ciò che si vede è il file scelto, aggiornato all'ultima lettura: solo allora si può agire sui suoi blocchi. */
  readonly diffReady = computed(() => { const diff = this.diff.value(); return diff !== null && sameFile(diff.file, this.file()) && this.diff.stale() === null; });

  constructor(private readonly api: Api, readonly ws: string, readonly repo: RepoId) {
    this.log = new CommitLog((query, signal) => api.log(ws, repo, query, signal));
    this.log.replacing = (next, vanished) => this.replacing(next, vanished);
    this.log.chosen = () => this.selected();
  }

  /** Posizione della vista: la tiene ferma il grafo, quando c'è. */
  anchor: ((next: readonly LogRow[]) => void) | null = null;

  private replacing(next: readonly LogRow[], vanished: boolean): void {
    this.anchor?.(next);
    // Il commit scelto non esiste più, per esempio dopo un amend: si passa a quello attuale.
    const now = vanished ? next.find((r) => r.commit.refs.includes('HEAD'))?.commit.sha : undefined;
    if (now !== undefined) this.pick(now);
  }

  /** Percorsi che l'utente sta cambiando da qui: se cambia altro, è stato qualcun altro. */
  private acting: ReadonlySet<string> = new Set();
  private movedAt = { list: -Infinity, stage: -Infinity };
  act(paths: Iterable<string>): void { this.acting = new Set(paths); }
  /** L'elenco dei file, o ciò che è in stage, è appena cambiato senza che l'utente lo chiedesse: un comando può riguardare ciò che c'era prima. */
  unsettled(what: 'list' | 'stage', quiet: number): boolean { return performance.now() - this.movedAt[what] < quiet; }

  private notice(before: RepoStatus | null, after: RepoStatus | null): void {
    if (!before || !after || before === after) return;
    const [old, now] = [before, after].map((s) => new Map(s.files.map((f) => [f.index === '?' ? `?\0${f.path}` : f.path, f]))) as [Map<string, FileChange>, Map<string, FileChange>];
    let arrived = false;
    for (const row of new Set([...old.keys(), ...now.keys()])) {
      const [was, is] = [old.get(row), now.get(row)];
      const { path } = (was ?? is)!;
      if (this.acting.has(path)) { arrived ||= codes(was) !== codes(is); continue; }
      if (codes(was) !== codes(is)) this.movedAt.list = performance.now();
      if (stagedPart(was) !== stagedPart(is)) this.movedAt.stage = performance.now();
    }
    // Ciò che si era chiesto è arrivato: da qui in poi, se quei file cambiano ancora, è qualcun altro.
    if (arrived) this.acting = new Set();
  }

  /** Com'era un file per chi lo sceglie adesso: le differenze che sta guardando, o ciò che ne dice l'elenco. */
  seen(file: FileItem): SeenFile {
    const diff = this.diff.value();
    const old = movesWith(file);
    return { path: file.path, ...(old ? { old: old[0] } : {}), ...(diff && sameFile(diff.file, file) ? { digest: diff.view.digest } : { mark: file.mark ?? '' }) };
  }
  /** Il file aperto, se è uno di quelli modificati, e com'era nella cartella quando si è letto lo stato. */
  opened(): { path: string; work: string } | null {
    const file = this.file();
    const listed = file && 'staged' in file.source ? this.status()?.files.find((f) => f.path === file.path) : undefined;
    return listed?.mark === undefined ? null : { path: listed.path, work: listed.mark.split(' ')[0]! };
  }

  follow(status: RepoStatus | null): void {
    this.notice(this.status(), status);
    const before = this.groups();
    const lead = this.chosen().changes ?? before.flat()[0]?.key;
    this.status.set(status);
    this.stayNear(before, lead);
    if (status && this.panel() === null) this.panel.set(status.files.length || status.pending || status.head === null ? 'changes' : 'commit');
  }

  /** Il file scelto è uscito dal suo elenco, perché lo si è messo in stage o perché un altro programma lo ha cambiato: si passa al vicino. */
  private stayNear(before: readonly FileItem[][], lead: string | undefined): void {
    if (lead === undefined || this.groups().flat().some((f) => f.key === lead)) return;
    const at = before.findIndex((g) => g.some((f) => f.key === lead));
    const old = before[at] ?? [];
    const from = old.findIndex((f) => f.key === lead);
    const next = [...old.slice(from + 1), ...old.slice(0, Math.max(0, from)).reverse()].find((f) => this.groups()[at]!.some((now) => now.key === f.key));
    this.chosen.update((all) => ({ ...all, changes: next?.key ?? null }));
  }

  /** Sceglie un commit senza cambiare pannello. hurry: se ne stanno scorrendo molti. */
  pick(sha: string, hurry = false): void {
    if (sha === this.selected() && (this.shown() || this.detail.busy())) return;
    this.selected.set(sha);
    this.readDetail({ wait: hurry ? HURRY_MS : 0 });
  }

  /** Si arriva da un ticket: il grafo mostra quel branch, o tutti, e il commit si sceglie da capo. */
  aim(ref: string | null): void {
    this.started = true;
    this.fromTip = ref !== null;
    this.selected.set(null);
    this.log.open(ref);
  }

  private readDetail(how: { wait?: number; keep?: boolean } = {}): void {
    const sha = this.selected();
    if (sha === null) return;
    this.detailVersion = this.log.version();
    void this.detail.read((signal) => this.api.commit(this.ws, this.repo, sha, signal), how);
  }

  /**
   * Da chiamare quando il grafo o lo stato sono stati riletti: legge i dettagli che mancano, per esempio perché si era
   * lasciata la tab prima della risposta, e rilegge quelli di un commit fuori dal grafo, che non ha altro modo di sapere
   * dove sono branch e tag.
   */
  refreshDetail(): void {
    if (this.selected() === null || this.detail.busy()) return;
    if (!this.shown()) this.readDetail();
    else if (this.detail.stale() !== null || (!this.row() && this.log.loaded() && this.detailVersion !== this.log.version())) this.readDetail({ keep: true });
  }

  /** Sceglie un commit e ne mostra i dettagli. */
  show(sha: string, hurry = false): void {
    this.pick(sha, hurry);
    this.panel.set('commit');
  }

  retryDetail(): void { this.readDetail(); }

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

  /** Sceglie più file modificati; lead è quello di cui si vedono le differenze. */
  pickFiles(keys: Iterable<string>, lead: string): void {
    this.picked.set(new Set(keys));
    this.choose(lead);
  }

  /** again: lo stesso file, che nel frattempo può essere cambiato. */
  readDiff(again = false): void {
    const file = this.file();
    if (!file) { this.diff.clear(); return; }
    const { path, old, source } = file;
    const before = this.diff.value();
    void this.diff.read(async (signal) => ({ file, view: await this.api.diff(this.ws, this.repo, old === undefined ? { path } : { path, old }, source, signal) }),
      { keep: again && before !== null && sameFile(before.file, file), same: (a, b) => a.view.digest === b.view.digest && a.view.hunkable === b.view.hunkable });
  }

  readBranches(): void { void this.branches.read((signal) => this.api.branches(this.ws, this.repo, signal), { keep: true }); }

  readOutgoing(ref: string | null): void {
    if (ref === null) this.outgoing.clear();
    else void this.outgoing.read((signal) => this.api.replaced(this.ws, this.repo, ref, signal), { keep: true });
  }

  /** La tab non si vede più: le risposte in arrivo non servono. */
  leave(): void {
    this.log.stop();
    this.detail.stop();
    this.diff.stop();
    this.branches.stop();
    this.outgoing.stop();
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
