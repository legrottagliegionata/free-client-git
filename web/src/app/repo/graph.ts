import { afterNextRender, afterRenderEffect, Component, computed, effect, ElementRef, inject, Injector, input, output, signal, untracked, viewChild } from '@angular/core';
import { Clock } from '../core/clock';
import { plural } from '../core/repos';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { RowWindow, WindowScroller } from '../ui/window';
import type { LogRow } from './commit-log';
import { exactDate, shortDate } from './dates';
import { drawGraph, hiddenLanes, ROW, spreadOf } from './graph-paths';
import { fitLabels, labelsOf, refName, type LabelKind } from './labels';
import { rowFor } from './list-keys';
import { personOf } from './people';
import type { RepoView } from './repo-view';
import { ScopeMenu } from './scope-menu';

/** Larghezza massima della colonna delle corsie, e quella che ha comunque a disposizione. */
const MOST = 260;
const LEAST = 96;
/** Parte del grafo che la colonna può occupare, se al messaggio resta il suo minimo. */
const SHARE = 0.3;
const MESSAGE = 220;
/** Sotto questa larghezza dell'autore resta solo il tondino. */
const NARROW = 620;
/** Larghezza delle altre colonne e degli spazi tra loro. */
const OTHERS = 130 + 74 + 30 + 14;
const OTHERS_NARROW = 22 + 66 + 24 + 10;
/** Parte della colonna del messaggio che le etichette possono occupare. */
const LABELS = 0.45;
/** Quando mancano meno righe di così alla fine si legge la pagina dopo. */
const AHEAD = 150;

const ICONS: Record<LabelKind, IconName> = { head: 'commit', branch: 'branch', remote: 'cloud', tag: 'tag' };

/** Il grafo dei commit. Nella pagina ci sono solo le righe che si vedono, e un solo disegno per tutte le linee. */
@Component({
  selector: 'app-graph',
  imports: [Empty, Hint, Icon, ScopeMenu, WindowScroller],
  template: `
    <div class="columns">
      <span class="lanes" aria-hidden="true">Grafo</span>
      <span class="grow" aria-hidden="true">Messaggio</span>
      <app-scope-menu [refs]="log().refs()" [branch]="branch()" [value]="log().scope()" (valueChange)="scope.emit($event)" />
      <span class="by" aria-hidden="true">{{ narrow() ? '' : 'Autore' }}</span><span class="when" aria-hidden="true">Data</span>
    </div>
    @if (log().gone(); as ref) {
      <p class="strip" role="status"><app-icon name="branch" /><span>Il branch <b>{{ name(ref) }}</b> non esiste più: qui ci sono tutti i branch.</span><button type="button" class="button quiet" (click)="log().gone.set(null)">Chiudi</button></p>
    }
    @if (log().error(); as why) {
      @if (log().loaded()) {
        <p class="strip bad" role="alert"><app-icon name="warn" /><span>Il grafo non è aggiornato. {{ why }}</span><button type="button" class="button small" (click)="log().retry()"><app-icon name="reload" />Riprova</button></p>
      } @else {
        <app-empty icon="warn" heading="Il grafo non si riesce a leggere" role="alert"><p>{{ why }}</p><button type="button" class="button again" (click)="log().retry()"><app-icon name="reload" />Riprova</button></app-empty>
      }
    }
    @if (log().loaded() && !log().rows().length) {
      <app-empty icon="commit" heading="Nessun commit"><p>Questo repository è appena nato. Il primo commit comparirà qui.</p></app-empty>
    } @else if (log().loaded() || log().rows().length) {
      <div class="focus-frame"><div class="scroller" tabindex="0" role="listbox" aria-label="Commit" [appWindow]="rows" [attr.aria-activedescendant]="active()" [attr.aria-busy]="!log().loaded() || null" (keydown)="key($event)">
        <div class="sheet" role="presentation" [style.height.px]="rows.total() + (tail() ? 40 : 0)">
          <div class="rows" role="presentation" [style.transform]="'translateY(' + rows.start() + 'px)'">
            @for (row of lines(); track row.sha) {
              <div class="row" role="option" [id]="'commit-' + row.sha" [class.chosen]="row.sha === view().selected()" [attr.aria-selected]="row.sha === view().selected()" [attr.aria-posinset]="row.index + 1"
                [attr.aria-setsize]="log().more() ? -1 : log().rows().length" [attr.aria-label]="row.label" (click)="view().show(row.sha)">
                <span class="lanes">@if (row.crowd) { <span class="crowd" [appHint]="row.crowd">+{{ row.hiddenLanes }}</span> }</span>
                <span class="what">
                  @if (row.labels.length) {
                    <span class="labels" [appHint]="row.refs">
                      @for (label of row.labels; track $index) {
                        <span class="ref" [class]="label.kind" [class.current]="label.current" [attr.data-lane]="label.kind === 'branch' || label.kind === 'head' ? row.color : null">
                          <app-icon class="small" [name]="icons[label.kind]" />@if (label.remotes.length) { <app-icon class="small" name="cloud" /> }<span>{{ label.text }}</span>
                        </span>
                      }
                      @if (row.hidden) { <span class="more">+{{ row.hidden }}</span> }
                    </span>
                  }
                  <span class="subject">{{ row.subject }}</span>
                </span>
                <span class="by" [appHint]="row.author"><span class="face" [attr.data-color]="row.person.color">{{ row.person.initials }}</span>@if (!narrow()) { <span class="name">{{ row.person.short }}</span> }</span>
                <span class="when" [appHint]="row.exact">{{ row.date }}</span>
              </div>
            }
            <svg class="drawing" aria-hidden="true" [attr.width]="spread().width" [attr.height]="lines().length * height + 16">
              @for (line of drawing().lines; track line.color) { <path [attr.data-lane]="line.color" [attr.d]="line.d" /> }
              @for (dot of drawing().dots; track dot.sha) {
                <g [attr.data-lane]="dot.color">
                  @if (dot.head) { <circle class="halo" [attr.r]="spread().dot + 3" [attr.cx]="dot.x" [attr.cy]="dot.y" /> }
                  <circle [class.merge]="dot.merge" [attr.r]="dot.merge ? spread().dot - 1.5 : spread().dot" [attr.cx]="dot.x" [attr.cy]="dot.y" />
                </g>
              }
            </svg>
          </div>
          @if (tail(); as text) { <p class="tail" role="presentation" [style.top.px]="rows.total()">{{ text }}</p> }
        </div>
      </div></div>
    } @else if (!log().error()) {
      <p class="unseen" role="status">Lettura dei commit…</p>
      <div class="waiting" aria-hidden="true">@for (width of bones; track $index) { <div><span class="bone dot"></span><span class="bone" [style.width.%]="width"></span></div> }</div>
    }
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
    .columns { display: flex; flex: none; align-items: center; gap: 10px; height: 30px; padding-right: 14px; border-bottom: 1px solid var(--line); background: var(--panel2); color: var(--faint); font-size: 11.5px; font-weight: 620; }
    .columns .lanes { padding-left: 14px; }
    .lanes { flex: none; width: var(--lanes); text-align: right; }
    .columns .lanes { text-align: left; }
    .crowd { padding-right: 2px; color: var(--muted); font-size: 10.5px; font-weight: 620; }
    .by { display: flex; flex: none; align-items: center; gap: 7px; width: 130px; min-width: 0; color: var(--muted); font-size: 12px; }
    .when { flex: none; width: 74px; color: var(--faint); font-size: 12px; text-align: right; }
    .columns :is(.by, .when) { color: inherit; font-size: inherit; }
    :host(.narrow) .by { width: 22px; }
    :host(.narrow) .when { width: 66px; }
    :host(.narrow) :is(.row, .columns) { gap: 8px; padding-right: 10px; }
    .focus-frame { flex: 1; }
    .scroller { flex: 1; min-height: 0; overflow: hidden auto; overflow-anchor: none; }
    .sheet { position: relative; }
    .rows { position: absolute; inset: 0 0 auto; will-change: transform; }
    .row { display: flex; align-items: center; gap: 10px; height: 32px; padding-right: 14px; white-space: nowrap; cursor: default; }
    .row:hover { background: var(--hover); }
    .row.chosen { background: var(--accent-bg); }
    .what { display: flex; flex: 1; align-items: center; gap: 6px; min-width: 0; }
    .labels { display: flex; flex: 0 1 auto; align-items: center; gap: 6px; min-width: 0; max-width: 45%; }
    .ref { gap: 4px; max-width: 230px; height: 20px; padding: 0 7px 0 5px; border-radius: 5px; font-size: 11.5px; }
    .ref.current { border-color: var(--tint); box-shadow: 0 0 0 1px var(--tint); }
    .more { flex: none; color: var(--muted); font-size: 11.5px; font-weight: 620; }
    .subject { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .name { overflow: hidden; text-overflow: ellipsis; }
    .face { display: grid; flex: none; place-items: center; width: 20px; height: 20px; border-radius: 50%; color: var(--on-solid); font-size: 9px; font-weight: 700; }
    .drawing { position: absolute; top: 0; left: 0; overflow: hidden; fill: none; stroke-width: 2.2; pointer-events: none; }
    path { stroke: var(--tint); }
    circle { fill: var(--tint); stroke: var(--panel); stroke-width: 2; }
    circle.merge { fill: var(--panel); stroke: var(--tint); }
    circle.halo { fill: var(--panel); stroke: var(--tint); stroke-width: 1.6; }
    .tail { position: absolute; right: 0; left: 0; padding: 10px 14px 0 calc(var(--lanes) + 10px); color: var(--muted); font-size: 12px; }
    .strip { display: flex; flex: none; align-items: center; gap: 10px; min-height: 36px; padding: 4px 10px 4px 14px; border-bottom: 1px solid var(--line); background: var(--accent-bg); font-size: 12px; }
    .strip span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .strip.bad { background: var(--bad-bg); color: var(--bad); }
    app-empty { flex: 1; }
    .again { margin-top: 12px; }
    .waiting { display: flex; flex: 1; flex-direction: column; overflow: hidden; }
    .waiting div { display: flex; flex: none; align-items: center; gap: 76px; height: 32px; padding-left: 17px; }
    .waiting .dot { width: 11px; height: 11px; border-radius: 50%; }
    [data-lane="0"] { --tint: var(--lane-0); } [data-lane="1"] { --tint: var(--lane-1); } [data-lane="2"] { --tint: var(--lane-2); } [data-lane="3"] { --tint: var(--lane-3); }
    [data-lane="4"] { --tint: var(--lane-4); } [data-lane="5"] { --tint: var(--lane-5); } [data-lane="6"] { --tint: var(--lane-6); } [data-lane="7"] { --tint: var(--lane-7); }
    [data-color="0"] { background: var(--ws-0); } [data-color="1"] { background: var(--ws-1); } [data-color="2"] { background: var(--ws-2); } [data-color="3"] { background: var(--ws-3); }
    [data-color="4"] { background: var(--ws-4); } [data-color="5"] { background: var(--ws-5); }
  `,
  host: { '[style.--lanes.px]': 'spread().width', '[class.narrow]': 'narrow()' },
})
export class Graph {
  readonly view = input.required<RepoView>();
  /** Branch attivo, o null se HEAD è staccato. */
  readonly branch = input.required<string | null>();
  readonly head = input.required<string | null>();
  /** Scelto un altro branch da mostrare; null per tutti. */
  readonly scope = output<string | null>();
  /** Invio: si passa ai file del commit. */
  readonly enter = output();

  private readonly clock = inject(Clock);
  private readonly injector = inject(Injector);
  private readonly scroller = viewChild(WindowScroller);
  private readonly list = viewChild<WindowScroller, ElementRef<HTMLElement>>(WindowScroller, { read: ElementRef });
  protected readonly icons = ICONS;
  protected readonly name = refName;
  protected readonly height = ROW;
  protected readonly bones = [52, 38, 61, 45, 33, 57, 48, 36, 64, 41];

  protected readonly log = computed(() => this.view().log);
  protected readonly rows = new RowWindow(() => this.log().rows().length, (n) => n * ROW);
  // Larghezza 0: la pagina non è ancora disposta.
  protected readonly narrow = computed(() => this.rows.width() > 0 && this.rows.width() < NARROW);
  /** Larghezza da dividere tra le corsie e il messaggio. */
  private readonly free = computed(() => (this.rows.width() || 1000) - (this.narrow() ? OTHERS_NARROW : OTHERS));
  protected readonly spread = computed(() => spreadOf(this.log().lanes(), Math.floor(Math.max(LEAST, Math.min(MOST, (this.rows.width() || 1000) * SHARE, this.free() - MESSAGE)))));
  private readonly room = computed(() => (this.free() - this.spread().width) * LABELS);
  protected readonly lines = computed(() => {
    const { first, last } = this.rows.range();
    return this.log().rows().slice(first, last).map((row, n) => this.line(row, first + n));
  });
  protected readonly drawing = computed(() => drawGraph(this.log().rows(), this.rows.range().first, this.rows.range().last, this.spread(), this.head()));
  /** La riga scelta, se è tra quelle nella pagina: solo così il suo nome si può leggere ad alta voce. */
  protected readonly active = computed(() => {
    const sha = this.view().selected();
    return this.lines().some((l) => l.sha === sha) ? `commit-${sha}` : null;
  });
  protected readonly tail = computed(() => {
    const log = this.log();
    if (!log.loaded()) return null;
    if (log.more()) return log.error() === null ? 'Lettura di altri commit…' : null;
    return log.shallow() ? 'La storia più vecchia non c’è: questo repository è un clone parziale.' : null;
  });

  constructor() {
    const restore = signal<number | null>(null);
    effect((clean) => {
      const view = this.view();
      untracked(() => {
        this.rows.top.set(view.scroll);
        restore.set(view.scroll);
      });
      view.anchor = (next) => {
        // In cima si resta in cima: i commit nuovi si devono vedere. Quando si cambia branch si riparte da lì.
        const top = view.log.loaded() ? this.hold(next) : 0;
        this.rows.top.set(top);
        restore.set(top);
      };
      view.log.inView = () => (this.rows.top() > 0 ? this.seen().map((r) => r.commit.sha) : []);
      clean(() => { view.anchor = null; view.log.inView = null; view.scroll = this.rows.top(); });
    });
    // Solo dopo che il foglio ha la sua nuova altezza si può scorrere fin lì; chi guarda non se ne accorge.
    afterRenderEffect({ write: () => {
      const top = restore();
      const scroller = this.scroller();
      if (top === null || !scroller || !this.log().rows().length) return;
      untracked(() => { scroller.scrollTo(top); restore.set(null); });
    } });
    effect(() => {
      const log = this.log();
      if (log.more() && !log.busy() && log.loaded() && this.rows.range().last > log.rows().length - AHEAD) untracked(() => void log.next());
    });
  }

  private seen(): readonly LogRow[] {
    const rows = this.log().rows();
    return rows.slice(this.rows.at(this.rows.top()), this.rows.at(this.rows.top() + this.rows.height()) + 1);
  }

  /** Dove scorrere perché la prima riga visibile rimasta stia nello stesso punto. */
  private hold(next: readonly LogRow[]): number {
    const top = this.rows.top();
    if (top <= 0) return 0;
    const places = new Map(next.map((row, n) => [row.commit.sha, n]));
    const first = this.rows.at(top);
    const seen = this.seen();
    const kept = seen.findIndex((row) => places.has(row.commit.sha));
    return kept < 0 ? top : Math.max(0, top + (places.get(seen[kept]!.commit.sha)! - (first + kept)) * ROW);
  }

  private line(row: LogRow, index: number) {
    const { commit, lane } = row;
    const { visible } = this.spread();
    const hidden = hiddenLanes(row, visible);
    const undrawn = hidden ? plural(hidden, 'corsia non disegnata', 'corsie non disegnate') : '';
    const crowd = hidden ? `${undrawn}: non c’è posto${lane.col >= visible ? ', e questo commit è in una di quelle' : ''}.\nAllargando il grafo se ne vedono di più.` : '';
    const all = labelsOf(commit.refs, this.branch());
    const count = fitLabels(all, this.room());
    const person = personOf(commit.author);
    const [date, exact] = [shortDate(commit.date, this.clock.now()), exactDate(commit.date)];
    const refs = all.map((l) => l.about).join('\n');
    const label = [commit.subject || 'Senza messaggio', ...(lane.merge ? [`merge di ${commit.parents.length} commit`] : []), ...all.map((l) => l.about.replaceAll('\n', ', ')), commit.author, exact, ...(hidden ? [undrawn] : [])].join(', ');
    return { sha: commit.sha, index, color: lane.color, subject: commit.subject || 'Senza messaggio', labels: all.slice(0, count), hidden: all.length - count, refs, author: commit.author, person, date, exact, label, crowd, hiddenLanes: hidden };
  }

  focus(): void { this.list()?.nativeElement.focus({ preventScroll: true }); }

  /** Porta in vista un commit del grafo. */
  reveal(sha: string): void {
    const at = this.log().indexOf(sha);
    if (at >= 0) afterNextRender({ write: () => this.scroller()?.scrollToRow(at) }, { injector: this.injector });
  }

  protected key(event: KeyboardEvent): void {
    if (event.key === 'Enter') { event.preventDefault(); this.enter.emit(); return; }
    const rows = this.log().rows();
    const to = rowFor(event, this.log().indexOf(this.view().selected()), rows.length, this.rows.page());
    if (to === null) return;
    event.preventDefault();
    this.view().show(rows[to]!.commit.sha, event.repeat);
    this.scroller()?.scrollToRow(to);
  }
}
