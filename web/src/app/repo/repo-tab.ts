import { Component, computed, DestroyRef, effect, ElementRef, inject, input, signal, untracked, viewChild } from '@angular/core';
import type { RepoId } from '../../../../shared/api';
import { shortRef } from '../core/branch-state';
import { marksOf, titleOf } from '../core/repos';
import { Store } from '../core/store';
import { Marks } from '../shell/marks';
import { Badge } from '../ui/badge';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { Segments, type Segment } from '../ui/segments';
import { Splitter } from '../ui/splitter';
import { Changes } from './changes';
import { CommitDetail } from './commit-detail';
import { FileDiff } from './file-diff';
import { Graph } from './graph';
import { RepoViews, type Panel } from './repo-view';

const SIDE = { start: 396, min: 300 };
const DIFF = { start: 0.36, min: 110 };
/** Ciò che deve restare al grafo. */
const GRAPH = { width: 450, height: 130 };

const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Tab di un repository: il grafo, le differenze del file scelto e, a destra, le modifiche o i dettagli di un commit. */
@Component({
  selector: 'app-repo-tab',
  imports: [Badge, Changes, CommitDetail, FileDiff, Graph, Hint, Icon, Marks, Segments, Splitter],
  template: `
    <header class="bar">
      <h1 class="unseen">{{ title() }}</h1>
      @if (head(); as it) {
        <span class="branch" [class.detached]="!it.branch" [appHint]="it.about"><app-icon [name]="it.branch ? 'branch' : 'commit'" /><span>{{ it.name }}</span>@if (!it.branch) { <span class="unseen">{{ it.about }}</span> }</span>
        @if (it.upstream) { <span class="upstream" appHint="Branch remoto seguito da questo"><app-icon name="cloud" /><span>{{ it.upstream }}</span></span> } @else if (it.branch) { <app-badge>solo locale</app-badge> }
        @if (missing(); as text) { <app-badge>{{ text }}</app-badge> }
      } @else if (status()?.error; as why) { <span class="error">{{ why }}</span> } @else { <span class="bone"></span> }
      <span class="grow"></span>
      <app-marks [marks]="marks()" role="img" [attr.aria-label]="facts()" [appHint]="facts()" />
    </header>
    <div class="work" #work>
      <div class="left">
        <app-graph [view]="view()" [branch]="status()?.branch ?? null" [head]="status()?.head ?? null" (scope)="scope($event)" (enter)="toFiles()" />
        @if (hasDiff()) {
          <app-splitter direction="horizontal" label="Altezza delle differenze" [value]="diffHeight()" [min]="diffLimits().min" [max]="diffLimits().max" (moved)="store.setLayout({ diff: $event })" />
          <app-file-diff [view]="view()" [style.height.px]="diffHeight()" />
        }
      </div>
      <app-splitter direction="vertical" label="Larghezza del riquadro a destra" [value]="sideWidth()" [min]="sideLimits().min" [max]="sideLimits().max" (moved)="store.setLayout({ side: $event })" />
      <aside [style.width.px]="sideWidth()" aria-label="Modifiche e dettagli">
        <app-segments label="Riquadro" [options]="panels()" [value]="view().panel() ?? 'changes'" (valueChange)="view().panel.set($any($event))" />
        @if (view().panel() === 'commit') { <app-commit-detail [view]="view()" [branch]="status()?.branch ?? null" (reach)="reach($event)" /> }
        @else if (view().panel() === 'changes') { <app-changes [view]="view()" /> }
      </aside>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--panel); }
    .bar { display: flex; flex: none; align-items: center; gap: 8px; min-width: 0; height: 51px; padding: 9px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; }
    .branch, .upstream { display: flex; align-items: center; min-width: 0; }
    .branch { flex: 0 1 auto; gap: 8px; height: 32px; padding-right: 4px; font-weight: 620; }
    .branch > app-icon { color: var(--accent); }
    .branch.detached > app-icon { color: var(--mod); }
    .upstream { flex: 0 2 auto; gap: 6px; color: var(--muted); font-size: 12px; }
    .branch > span:not(.unseen), .upstream > span { overflow: hidden; text-overflow: ellipsis; }
    .error { overflow: hidden; text-overflow: ellipsis; }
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
  private readonly views = inject(RepoViews);
  private readonly work = viewChild.required<ElementRef<HTMLElement>>('work');
  private readonly graph = viewChild.required(Graph);
  private readonly detail = viewChild(CommitDetail);
  private readonly size = signal({ width: 0, height: 0 });

  protected readonly view = computed(() => { const id = this.repo(); const ws = this.store.active()!.id; return untracked(() => this.views.of(ws, id)); });
  private readonly info = computed(() => this.store.repos().find((r) => r.id === this.repo()));
  protected readonly status = computed(() => this.store.status().get(this.repo()) ?? null);
  protected readonly title = computed(() => { const { name, place } = titleOf(this.store.repos(), this.repo()); return `${name} ${place}`.trim(); });
  protected readonly head = computed(() => {
    const status = this.status();
    if (!status || status.error !== undefined) return null;
    const { branch, upstream, head } = status;
    if (branch !== null) return { branch, upstream, name: branch, about: head === null ? 'Branch attivo, ancora senza commit' : 'Branch attivo' };
    return { branch: null, upstream: null, name: `HEAD staccato su ${head?.slice(0, 8)}`, about: 'Nessun branch attivo: un commit fatto qui non starebbe in nessun branch' };
  });
  // Da sola, perché rileggere i branch costa e lo stato cambia più spesso.
  private readonly integration = computed(() => this.status()?.integration);
  /** Commit del branch che non sono in quello di integrazione. */
  protected readonly missing = computed(() => {
    const { branch, integration } = this.status() ?? {};
    const info = this.view().branches.value()?.find((b) => b.ref === `refs/heads/${branch}`);
    if (!info || !integration || info.missing === null) return null;
    const target = shortRef(integration);
    return target === branch ? null : info.missing ? `${info.missing} non in ${target}` : `tutto in ${target}`;
  });
  // Gli altri contatori sono già nella barra laterale: qui quelli del branch, e l'operazione rimasta in sospeso.
  protected readonly marks = computed(() => { const info = this.info(); return info ? marksOf(info, this.status() ?? undefined).filter((m) => m.kind === 'op' || m.kind === 'push' || m.kind === 'pull') : []; });
  protected readonly facts = computed(() => this.marks().map((m) => m.title).join(', '));
  protected readonly panels = computed<Segment[]>(() => {
    const { unstaged, staged } = this.view().changes();
    const count = new Set([...unstaged, ...staged].map((f) => f.path)).size;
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
    effect((clean) => { const view = this.view(); clean(() => view.leave()); });

    effect(() => this.view().follow(this.status()));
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
    effect(() => { if (this.view().log.gone() !== null) untracked(() => this.store.setGraphRef(this.repo(), null)); });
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

  protected toFiles(): void {
    this.view().panel.set('commit');
    setTimeout(() => this.detail()?.focus());
  }
}
