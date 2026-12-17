import { Component, computed, DestroyRef, effect, ElementRef, inject, input, signal, untracked, viewChild } from '@angular/core';
import type { RepoId } from '../../../../shared/api';
import { Api, ApiError } from '../core/api';
import { INDEX_ONLY, Ops } from '../core/ops';
import { titleOf } from '../core/repos';
import { Store } from '../core/store';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { Segments, type Segment } from '../ui/segments';
import { Splitter } from '../ui/splitter';
import { Changes } from './changes';
import { CommitDetail } from './commit-detail';
import { FileDiff } from './file-diff';
import { Graph } from './graph';
import { JobOutput } from './job-output';
import { PendingBanner } from './pending-banner';
import { pushState, whyNotSent } from './push-state';
import { RepoActions } from './repo-actions';
import { RepoViews, type Panel } from './repo-view';

const SIDE = { start: 396, min: 300 };
const DIFF = { start: 0.36, min: 110 };
/** Ciò che deve restare al grafo. */
const GRAPH = { width: 450, height: 130 };

/** Ogni quanto si controlla se il file che si sta guardando è cambiato: scriverci non dà eventi. */
const LOOK_MS = 5_000;

const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Tab di un repository: il grafo, le differenze del file scelto e, a destra, le modifiche o i dettagli di un commit. */
@Component({
  selector: 'app-repo-tab',
  imports: [Changes, CommitDetail, FileDiff, Graph, Hint, Icon, JobOutput, PendingBanner, RepoActions, Segments, Splitter],
  template: `
    <header class="bar"><h1 class="unseen">{{ title() }}</h1><app-repo-actions [view]="view()" [status]="status()" [branch]="branch()" (explain)="explained.set(situation())" /></header>
    <p class="unseen spoken" role="status">{{ ops.spoken() }}</p>
    <div class="work" #work>
      <div class="left">
        @if (status(); as it) { @if (it.pending) { <app-pending-banner [view]="view()" [status]="it" (message)="toMessage()" /> } }
        @if (strangers(); as it) {
          <div class="strangers" role="alert"><app-icon name="warn" /><p>{{ it.text }}@if (it.command) { <code>{{ it.command }}</code> }</p>@if (!it.command) { <button type="button" class="button small" (click)="actions().force()">Push forzato…</button> }
            <button type="button" class="button bare small" aria-label="Chiudi l’avviso" appHint="Chiudi" (click)="explained.set('')"><app-icon class="small" name="x" /></button></div>
        }
        @if (top(); as run) { <app-job-output class="flat" [run]="run" (again)="actions().again($event)" /> }
        <app-graph [view]="view()" [branch]="status()?.branch ?? null" [head]="status()?.head ?? null" (scope)="scope($event)" (enter)="toFiles()" />
        @if (hasDiff()) {
          <app-splitter direction="horizontal" label="Altezza delle differenze" [value]="diffHeight()" [min]="diffLimits().min" [max]="diffLimits().max" (moved)="store.setLayout({ diff: $event })" />
          <app-file-diff [view]="view()" [hunkAction]="hunkAction()" [busy]="current() !== null" [acting]="staging()" [failed]="block() !== null" (hunk)="hunk($event)" [style.height.px]="diffHeight()">@if (block(); as run) { <app-job-output class="flat" [run]="run" /> }</app-file-diff>
        }
      </div>
      <app-splitter direction="vertical" label="Larghezza del riquadro a destra" [value]="sideWidth()" [min]="sideLimits().min" [max]="sideLimits().max" (moved)="store.setLayout({ side: $event })" />
      <aside [style.width.px]="sideWidth()" aria-label="Modifiche e dettagli" (pointerenter)="look()">
        <app-segments label="Riquadro" [options]="panels()" [value]="view().panel() ?? 'changes'" (valueChange)="view().panel.set($any($event))" />
        @if (view().panel() === 'commit') { <app-commit-detail [view]="view()" [branch]="status()?.branch ?? null" (reach)="reach($event)" /> }
        @else if (view().panel() === 'changes') { <app-changes [view]="view()" [status]="status()" [branch]="branch()" /> }
      </aside>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--panel); }
    .bar { flex: none; min-width: 0; }
    .strangers { display: flex; flex: none; align-items: center; gap: 10px; padding: 8px 8px 8px 14px; border-bottom: 1px solid color-mix(in srgb, var(--mod) 30%, transparent); background: var(--mod-bg); font-size: 12px; }
    .strangers p { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .strangers code { margin-left: .5em; font: 11.5px var(--mono); user-select: all; }
    .strangers > app-icon { align-self: flex-start; margin-top: 4px; color: var(--mod); }
    .work { display: flex; flex: 1; min-height: 0; }
    .left { display: flex; flex: 1; flex-direction: column; min-width: 0; }
    app-graph { flex: 1; }
    aside { display: flex; flex: none; flex-direction: column; min-height: 0; background: var(--panel2); }
    app-segments { display: flex; flex: none; margin: 10px 10px 2px; }
  `,
})
export class RepoTab {
  readonly repo = input.required<RepoId>();
  protected readonly store = inject(Store);
  protected readonly ops = inject(Ops);
  private readonly api = inject(Api);
  private readonly views = inject(RepoViews);
  private readonly work = viewChild.required<ElementRef<HTMLElement>>('work');
  private readonly graph = viewChild.required(Graph);
  private readonly detail = viewChild(CommitDetail);
  private readonly changes = viewChild(Changes);
  protected readonly actions = viewChild.required(RepoActions);
  private readonly size = signal({ width: 0, height: 0 });

  protected readonly view = computed(() => { const id = this.repo(); const ws = this.store.active()!.id; return untracked(() => this.views.of(ws, id)); });
  protected readonly status = computed(() => this.store.status().get(this.repo()) ?? null);
  protected readonly title = computed(() => { const { name, place } = titleOf(this.store.repos(), this.repo()); return `${name} ${place}`.trim(); });
  // Da sola, perché rileggere i branch costa e lo stato cambia più spesso.
  private readonly integration = computed(() => this.status()?.integration);
  protected readonly branch = computed(() => { const branch = this.status()?.branch; return this.view().branches.value()?.find((b) => b.ref === `refs/heads/${branch}`); });

  // --- Operazioni
  protected readonly current = computed(() => this.ops.current(this.view().ws, this.view().repo));
  protected readonly staging = computed(() => INDEX_ONLY.includes(this.current()?.kind ?? ''));
  private readonly shownAt = (place: 'top' | 'diff') => computed(() => { const run = this.ops.at(this.view().ws, this.view().repo, place); return run && (run.slow() || run.ended()) ? run : null; });
  protected readonly top = this.shownAt('top');
  protected readonly block = this.shownAt('diff');
  /** Branch e remoto com'erano quando si è chiesto perché il push non parte: appena cambiano, la spiegazione non vale più. */
  protected readonly situation = computed(() => { const s = this.status(); return s ? [s.branch, s.head, s.ahead, s.behind, this.view().outgoing.value()?.remoteSha].join() : ''; });
  protected readonly explained = signal('');
  protected readonly strangers = computed(() => {
    const [status, plan] = [this.status(), this.view().outgoing.value()];
    if (!status || !plan || this.explained() !== this.situation()) return null;
    const { kind } = pushState(status, this.branch(), plan);
    return kind === 'diverged' || kind === 'rewritten' ? whyNotSent(plan) : null;
  });
  /** Di che cosa serve sapere i commit: solo se c'è da scegliere o da confermare. */
  private readonly toSend = computed(() => {
    const [status, info] = [this.status(), this.branch()];
    if (!status?.branch || !status.head || !info) return null;
    // Chi non segue un branch remoto, o lo ha perso, deve sapere se sul remoto quel nome c'è già.
    const first = info.gone || (info.upstream === null && status.remote !== undefined);
    return first || (info.upstream && status.ahead) ? `refs/heads/${status.branch} ${status.head} ${first} ${status.ahead} ${status.behind}` : null;
  });
  protected readonly hunkAction = computed(() => {
    const file = this.view().file();
    if (!file || !('staged' in file.source) || file.letter === '!') return null;
    return file.source.staged ? 'Togli il blocco dallo stage' : 'Metti in stage il blocco';
  });

  protected readonly panels = computed<Segment[]>(() => {
    const { conflicts, unstaged, staged } = this.view().changes();
    const count = new Set([...conflicts, ...unstaged, ...staged].map((f) => f.path)).size;
    return [{ key: 'changes' satisfies Panel, label: 'Modifiche', ...(count ? { count, tone: 'mod' as const } : {}) }, { key: 'commit' satisfies Panel, label: 'Dettagli commit' }];
  });

  protected readonly hasDiff = computed(() => this.view().file() !== null || (this.view().panel() === 'commit' && this.view().selected() !== null && this.view().detail.error() === null));
  protected readonly sideLimits = computed(() => ({ min: SIDE.min, max: Math.max(SIDE.min, this.size().width - GRAPH.width) }));
  protected readonly diffLimits = computed(() => ({ min: DIFF.min, max: Math.max(DIFF.min, this.size().height - GRAPH.height) }));
  protected readonly sideWidth = computed(() => within(this.store.layout().side ?? SIDE.start, this.sideLimits().min, this.sideLimits().max));
  protected readonly diffHeight = computed(() => Math.round(within(this.store.layout().diff ?? this.size().height * DIFF.start, this.diffLimits().min, this.diffLimits().max)));

  private readonly files = computed(() => this.store.readingsOf(this.repo()));
  private readonly history = computed(() => this.store.historyOf(this.repo()));

  constructor() {
    const measure = new ResizeObserver(() => { const { clientWidth: width, clientHeight: height } = this.work().nativeElement; this.size.set({ width, height }); });
    effect(() => measure.observe(this.work().nativeElement));
    inject(DestroyRef).onDestroy(() => measure.disconnect());
    const looking = setInterval(() => void this.look(), LOOK_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(looking));
    effect((clean) => { const view = this.view(); clean(() => view.leave()); });

    effect(() => { const [view, status] = [this.view(), this.status()]; untracked(() => view.follow(status)); });
    // Il file modificato che si sta guardando. Prima del grafo: all'apertura lo legge chi segue la scelta del file.
    effect(() => {
      const view = this.view();
      this.files();
      untracked(() => { const file = view.file(); if (view.started && file && 'staged' in file.source) view.readDiff(true); });
    });
    effect(() => {
      const view = this.view();
      this.history();
      untracked(() => {
        const ref = this.store.graphRef(this.repo());
        if (this.store.takeAim(this.repo())) { view.aim(ref); return; }
        if (!view.started) { view.started = true; view.log.open(ref); return; }
        void view.log.refresh();
        view.refreshDetail();
        if (view.branches.stale() !== null) view.readBranches();
      });
    });
    effect(() => {
      const view = this.view();
      const status = this.status();
      if (view.selected() !== null || !view.log.loaded() || !status) return;
      const first = view.log.rows()[0]?.commit.sha;
      const sha = view.fromTip ? first : status.head ?? first;
      if (sha !== undefined) untracked(() => view.pick(sha));
    });
    effect(() => { const view = this.view(); view.log.version(); untracked(() => view.refreshDetail()); });
    effect(() => { const view = this.view(); view.file(); untracked(() => view.readDiff()); });
    effect(() => {
      const view = this.view();
      if (view.log.version() !== null && this.integration() !== undefined) untracked(() => view.readBranches());
    });
    effect(() => {
      const view = this.view();
      const toSend = this.toSend();
      view.log.version();
      untracked(() => view.readOutgoing(toSend && toSend.split(' ')[0]!));
    });
    effect(() => { if (this.view().log.gone() !== null) untracked(() => this.store.setGraphRef(this.repo(), null)); });
  }

  private looking = false;
  /** Se il file aperto è cambiato nella cartella rilegge lo stato, e con lui le differenze: quelle sullo schermo devono essere le ultime. */
  protected async look(): Promise<void> {
    const view = this.view();
    const open = view.opened();
    if (this.looking || !open || this.current() || document.visibilityState !== 'visible' || this.api.expired()) return;
    this.looking = true;
    try {
      const { work } = await this.api.file(view.ws, view.repo, open.path);
      // Intanto lo stato può essere stato riletto.
      const now = view.opened();
      if (now?.path === open.path && now.work !== work) await this.store.reread(view.ws, view.repo, 'files');
      else if (view.diff.stale() !== null) view.readDiff(true);
    } catch (error) {
      // La cartella può essere stata cancellata: lo dice lo stato. Per il resto si riprova tra poco, e se il server non risponde c'è già l'avviso di connessione.
      if (error instanceof ApiError && error.status === 404) await this.store.reread(view.ws, view.repo, 'files').catch(() => {});
    } finally { this.looking = false; }
  }

  protected scope(ref: string | null): void {
    const { log } = this.view();
    this.store.setGraphRef(this.repo(), ref);
    log.gone.set(null);
    log.open(ref);
  }

  protected async reach(sha: string): Promise<void> {
    if (await this.view().reach(sha)) this.graph().reveal(sha);
  }

  /** Il blocco è quello che si vede: percorso, lato e impronta vengono dalle differenze mostrate, non dal file scelto nel frattempo. */
  protected hunk(hunk: number): void {
    const view = this.view();
    const diff = view.diff.value();
    if (!diff || !view.diffReady() || view.diff.busy() || !('staged' in diff.file.source)) return;
    view.act([diff.file.path]);
    this.ops.start(view.ws, view.repo, { op: 'hunk', path: diff.file.path, staged: diff.file.source.staged, hunk, digest: diff.view.digest }, 'diff');
  }

  protected toMessage(): void {
    this.view().panel.set('changes');
    setTimeout(() => this.changes()?.focusMessage());
  }

  protected toFiles(): void {
    this.view().panel.set('commit');
    setTimeout(() => this.detail()?.focus());
  }
}
