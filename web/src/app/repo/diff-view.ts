import { afterRenderEffect, Component, computed, effect, ElementRef, input, output, signal, untracked, viewChild } from '@angular/core';
import type { DiffView as Diff } from '../../../../shared/api';
import { plural } from '../core/repos';
import { Empty } from '../ui/empty';
import { Icon, type IconName } from '../ui/icon';
import { Stillness } from '../ui/stillness';
import { RowWindow, WindowScroller } from '../ui/window';
import { diffRows, partsOf, type LineRow } from './diff-rows';
import { languageOf } from './syntax/languages';
import { paint, type Painted } from './syntax/paint';

const LINE = 20;
/** Intestazione di un blocco. */
const HEAD = 28;
const SIGNS = { context: ' ', add: '+', del: '−' };

/** Perché non ci sono righe da mostrare, in parole. */
function whyEmpty(diff: Diff): { heading: string; text: string } {
  const lines = diff.header.split('\n');
  const value = (start: string) => lines.find((l) => l.startsWith(start))?.slice(start.length);
  if (diff.binary) return { heading: 'File binario', text: 'Le differenze non si possono mostrare come testo.' };
  const mode = value('new mode ');
  const access = mode === '100755' ? 'Il file è diventato eseguibile.' : mode === '100644' ? 'Il file non è più eseguibile.' : 'Il file è diventato di un altro tipo.';
  const from = value('rename from ');
  if (from !== undefined) return mode === undefined ? { heading: 'Cambia solo il nome', text: `Prima si chiamava ${from}. Il contenuto è lo stesso.` } : { heading: 'Cambiano nome e permessi', text: `Prima si chiamava ${from}. ${access}` };
  if (value('copy from ') !== undefined) return { heading: 'Copia identica', text: `È uguale a ${value('copy from ')}.` };
  if (mode !== undefined) return { heading: 'Cambiano solo i permessi', text: access };
  if (value('new file mode ') !== undefined) return { heading: 'File nuovo e vuoto', text: 'Non contiene nessuna riga.' };
  if (value('deleted file mode ') !== undefined) return { heading: 'File eliminato', text: 'Era vuoto.' };
  return { heading: 'Nessuna differenza', text: 'Il contenuto è uguale: il file può essere tornato com’era, o non essere un file di testo.' };
}

/** Differenze di un file. Nella pagina ci sono solo le righe che si vedono; i colori della sintassi arrivano un momento dopo il testo. */
@Component({
  selector: 'app-diff-view',
  imports: [Empty, Icon, WindowScroller],
  template: `
    @if (model().rows.length) {
      @if (diff().truncated) { <p class="strip warn"><app-icon name="warn" /><span>Differenze troppo grandi: qui c’è solo la prima parte, {{ count() }}.</span></p> }
      @if (hunkAction() !== null && !diff().hunkable) { <p class="strip warn"><app-icon name="file" /><span>Di questo file non si possono scegliere i blocchi: si mette in stage solo per intero.</span></p> }
      <div class="focus-frame"><div class="scroller" tabindex="0" role="region" aria-label="Differenze" [appWindow]="rows" (scroll)="still.scrolled(top())">
        <div #sheet class="sheet" [style.height.px]="rows.total() + 8" [style.--columns]="model().columns" [style.--digits]="model().digits">
          <div class="rows" [style.transform]="'translateY(' + rows.start() + 'px)'">
            @for (row of shown(); track row.index) {
              @if (row.hunk; as hunk) {
                <div class="hunk" [class.first]="row.index === 0"><div class="title"><span class="range">{{ hunk.range }}</span><span class="where">{{ hunk.context }}</span>
                  @if (hunkAction(); as action) { @if (diff().hunkable) { <button type="button" class="button small" [class.settling]="still.waits(placeOf(hunk.hunk))" [attr.aria-disabled]="busy() || null" (click)="choose($event, hunk.hunk)" (keydown)="held($event)"><app-icon [name]="hunkIcon()" />{{ action }}</button> } }
                </div></div>
              } @else if (row.line; as line) {
                <div class="line" [class]="line.kind"><span class="gutter"><i>{{ line.old }}</i><i>{{ line.now }}</i><b>{{ signs[line.kind] }}</b></span><code>@for (part of row.parts; track $index) {<span [class]="part.look">{{ part.text }}</span>}</code>@if (line.ending) {<em>{{ line.ending }}</em>}</div>
              }
            }
          </div>
        </div>
      </div></div>
    } @else {
      <app-empty class="compact" icon="file" [heading]="empty().heading"><p>{{ empty().text }}</p></app-empty>
    }
  `,
  styles: `
    :host { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; background: var(--panel); }
    app-empty { flex: 1; }
    .focus-frame { flex: 1; }
    .scroller { flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; font: 12px/20px var(--mono); }
    /* La larghezza viene dalla riga più lunga di tutto il file: la barra in basso non cambia mentre si scorre. Quella di alcuni
       caratteri non si può prevedere: le righe sono larghe almeno quanto la più larga tra quelle disegnate. */
    .sheet { --number: calc(var(--digits) * 1ch + 18px); position: relative; width: calc(var(--columns) * 1ch + 2 * var(--number) + 60px); min-width: 100%; }
    .rows { position: absolute; top: 0; left: 0; width: max-content; min-width: 100%; will-change: transform; }
    .line { display: flex; height: 20px; white-space: pre; tab-size: 4; }
    .gutter { position: sticky; left: 0; z-index: 1; display: flex; flex: none; background: var(--panel); user-select: none; }
    i { width: max(44px, var(--number)); padding-right: 10px; color: var(--faint); font-size: 11px; font-style: normal; text-align: right; }
    b { width: 18px; font-weight: 400; }
    code { font: inherit; unicode-bidi: isolate; }
    .add, .add .gutter { background: var(--add); }
    .del, .del .gutter { background: var(--del); }
    .add i { background: var(--add-strong); color: var(--code-comment); }
    .del i { background: var(--del-strong); color: var(--code-comment); }
    .add .changed { background: var(--add-strong); }
    .del .changed { background: var(--del-strong); }
    /* Spazi in fondo a una riga cambiata: altrimenti non si vedrebbero. */
    .blank { border-radius: 2px; background: repeating-linear-gradient(90deg, color-mix(in srgb, var(--bad) 45%, transparent) 0 3px, transparent 3px 1ch) !important; }
    em { align-self: center; margin-left: 8px; padding: 0 6px; border: 1px solid currentColor; border-radius: 4px; color: var(--code-comment); font: 600 10px/14px var(--font); user-select: none; }
    .cut { color: var(--code-comment); font-style: italic; }
    .keyword { color: var(--code-keyword); }
    .name { color: var(--code-name); }
    .type { color: var(--code-type); }
    .value { color: var(--code-value); }
    .comment { color: var(--code-comment); }
    .hunk { height: 28px; border-block: 1px solid var(--line2); background: var(--panel2); }
    .hunk.first { border-top-color: transparent; }
    /* Resta dov'è anche quando una riga lunga fa scorrere il resto di lato. */
    .title { position: sticky; left: 0; display: flex; align-items: center; gap: 12px; width: var(--seen); height: 26px; padding: 0 8px 0 14px; color: var(--muted); font-size: 11px; white-space: pre; }
    .range { flex: none; }
    .where { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .title .button.settling { opacity: .45; }
    .title .button { height: 22px; padding: 0 8px; font: 600 11.5px var(--font); }
  `,
  host: { '[style.--seen.px]': 'rows.width()' },
})
export class DiffView {
  readonly diff = input.required<Diff>();
  /** Percorso del file: dà il linguaggio per i colori. */
  readonly path = input('');
  /** Che cosa si sta guardando. Se non cambia, un diff nuovo è lo stesso file riletto e la posizione resta. */
  readonly subject = input('');
  /** Azione offerta per ogni blocco, per esempio "Metti in stage il blocco"; senza, i blocchi si guardano soltanto. */
  readonly hunkAction = input<string | null>(null);
  readonly hunkIcon = input<IconName>('plus');
  /** Adesso l'azione non si può usare: i pulsanti restano al loro posto, spenti. */
  readonly busy = input(false);
  /** Un blocco, o un file, sta entrando in stage: dura poco, e i clic su altri blocchi si ricordano. */
  readonly acting = input(false);
  /** L'ultimo blocco non è entrato: l'avviso va letto, e da soli non si prosegue. */
  readonly failed = input(false);
  /** Numero del blocco su cui si è scelta l'azione. */
  readonly hunk = output<number>();

  protected readonly signs = SIGNS;
  protected readonly still = new Stillness();
  private readonly sheet = viewChild<ElementRef<HTMLElement>>('sheet');
  /** Un blocco è quello se ha le stesse righe: i numeri nell'intestazione cambiano quando se ne va uno sopra. */
  private readonly hunks = computed(() => this.diff().hunks.map((h) => h.lines.join('\n')));
  /** Blocchi scelti mentre ne entrava un altro: appena si può si cercano tra quelli nuovi. */
  private waiting: string[] = [];
  private sent: string | null = null;
  private readonly scroller = viewChild(WindowScroller);
  protected readonly model = computed(() => diffRows(this.diff()));
  protected readonly count = computed(() => { const { rows, hunks } = this.model(); return plural(rows.length - hunks.length, 'riga', 'righe').replace(/\d+/, (n) => Number(n).toLocaleString('it')); });
  protected readonly empty = computed(() => whyEmpty(this.diff()));
  /** Ogni intestazione di blocco sopra una riga la sposta un po' più in basso. */
  protected readonly rows: RowWindow = new RowWindow(() => this.model().rows.length, (n) => {
    const { hunks } = this.model();
    let [low, high] = [0, hunks.length];
    while (low < high) { const middle = (low + high) >> 1; if (hunks[middle]! < n) low = middle + 1; else high = middle; }
    return n * LINE + low * (HEAD - LINE);
  });

  private readonly painted = signal<{ tokens: Painted }>({ tokens: new Map() });
  protected readonly shown = computed(() => {
    const { first, last } = this.rows.range();
    const { tokens } = this.painted();
    return this.model().rows.slice(first, last).map((row, n) => (
      row.kind === 'hunk' ? { index: first + n, hunk: row, line: null, parts: [] } : { index: first + n, hunk: null, line: row as LineRow, parts: partsOf(row, tokens.get(row)) }
    ));
  });

  constructor() {
    // Anche l'altezza: sopra può essere comparso o sparito un avviso.
    afterRenderEffect({ read: () => { this.hunks(); this.rows.height(); untracked(() => this.place()); } });
    effect(() => { this.subject(); this.waiting = []; });
    effect(() => {
      if (this.acting() || this.busy()) return;
      if (this.failed()) this.waiting = [];
      const hunks = this.hunks();
      this.sent = null;
      while (this.waiting.length) {
        const wanted = this.waiting.shift()!;
        const at = hunks.indexOf(wanted);
        // Con due uguali non si sa quale era.
        if (at < 0 || hunks.indexOf(wanted, at + 1) >= 0) continue;
        untracked(() => this.send(at));
        break;
      }
    });
    effect((clean) => {
      const { rows } = this.model();
      const language = languageOf(this.path());
      const tokens: Painted = new Map();
      const stop = new AbortController();
      clean(() => stop.abort());
      untracked(() => this.painted.set({ tokens }));
      if (!language || !rows.length) return;
      // Prima si vede il testo, poi arrivano i colori: se non si riescono a caricare resta il testo.
      const show = () => { if (!stop.signal.aborted) this.painted.set({ tokens }); };
      setTimeout(() => { if (!stop.signal.aborted) paint(rows, language, tokens, show, stop.signal).catch(() => {}); });
    });
    let last: string | undefined;
    afterRenderEffect({ write: () => {
      this.diff();
      const subject = this.subject();
      if (subject === last) return;
      last = subject;
      untracked(() => this.scroller()?.scrollTo(0));
    } });
  }

  /** Un Invio tenuto premuto sceglierebbe un blocco dopo l'altro. */
  protected held(event: KeyboardEvent): void { if (event.repeat && event.key === 'Enter') event.preventDefault(); }
  protected choose(event: MouseEvent, hunk: number): void {
    const lines = this.hunks()[hunk]!;
    if (!this.still.ready(this.placeOf(hunk), event)) return;
    if (!this.busy()) this.send(hunk);
    else if (this.acting() && lines !== this.sent && !this.waiting.includes(lines)) this.waiting.push(lines);
    else return;
    this.still.accepted([lines], event);
  }
  private send(hunk: number): void { this.sent = this.hunks()[hunk]!; this.hunk.emit(hunk); }

  protected top(): number { return this.sheet()?.nativeElement.getBoundingClientRect().top ?? 0; }
  /** Di due blocchi uguali conta anche dove stanno. */
  protected placeOf(hunk: number): string { return `${this.rows.offsetOf(this.model().hunks[hunk]!)} ${this.hunks()[hunk]}`; }
  private place(): void { this.still.placed(this.top(), this.hunks().map((_, n) => [this.placeOf(n), 0, this.hunks()[n]!] as const)); }
}
