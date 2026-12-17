import { afterRenderEffect, Component, computed, ElementRef, inject, input, linkedSignal, output, untracked, viewChild } from '@angular/core';
import { plural } from '../core/repos';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { Stillness } from '../ui/stillness';
import { RowWindow, WindowScroller } from '../ui/window';
import { FileLetter } from './file-letter';
import { isNested, shortFolder, splitPath, type FileItem } from './files';
import { rowFor } from './list-keys';

const HEIGHT = 29;
let lists = 0;

/** Ciò che si può fare ai file di un elenco: il pulsante di ogni riga, e la barra spaziatrice per quelli scelti. */
export interface FileAction { icon: IconName; /** "Metti in stage". */ verb: string }

/**
 * Elenco di file da cui se ne sceglie uno, o più di uno se c'è un'azione. Occupa solo lo spazio che gli serve, e anche con migliaia
 * di file resta leggero.
 */
@Component({
  selector: 'app-file-list',
  imports: [FileLetter, Hint, Icon, WindowScroller],
  template: `
    <div class="scroller" role="listbox" tabindex="0" [attr.aria-label]="label()" [attr.aria-multiselectable]="action() ? true : null" [attr.aria-describedby]="action() ? id + '-how' : null" [appWindow]="rows" [attr.aria-activedescendant]="active()"
      [style.max-height.px]="files().length ? rows.total() : null" (keydown)="key($event)" (focus)="arrive()" (scroll)="scrolled()">
      @if (!files().length && nothing()) { <p class="nothing">{{ nothing() }}</p> }
      <div #sheet class="sheet" role="presentation" [style.height.px]="rows.total()">
        <div role="presentation" [style.transform]="'translateY(' + rows.start() + 'px)'">
          @for (row of shown(); track row.key) {
            <div class="file" role="option" [id]="id + '-' + row.index" [class.chosen]="isChosen(row.key)" [class.lead]="row.key === choice().lead" [class.going]="going().has(row.path)" [attr.aria-selected]="isChosen(row.key)" [attr.aria-label]="row.label" [attr.aria-posinset]="row.index + 1" [attr.aria-setsize]="files().length"
              (click)="click($event, row.index)">
              <span class="what" [appHint]="row.hint"><app-file-letter [letter]="row.letter" [tone]="row.tone" /><span class="name">{{ row.name }}</span><span class="folder">{{ row.folder }}</span></span>
              @if (row.added !== null) { <span class="count">@if (row.added) { <span class="added">+{{ row.added }}</span> } @if (row.removed) { <span class="removed">−{{ row.removed }}</span> }</span> }
              @if (action(); as it) { @if (!row.nested) {
                <button type="button" class="act" [class.settling]="still.waits(row.key)" tabindex="-1" [attr.aria-label]="it.verb + ' ' + many(row)" [appHint]="locked() || it.verb + ' ' + many(row)" [attr.aria-disabled]="locked() ? true : null" (click)="press($event, row.key)"><app-icon [name]="it.icon" /></button>
              } }
            </div>
          }
        </div>
      </div>
    </div>
    @if (action(); as it) { <span class="unseen" [id]="id + '-how'">Barra spaziatrice: {{ it.verb.toLowerCase() }} i file scelti</span> }
  `,
  host: { class: 'focus-frame' },
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; overflow: hidden; border-radius: var(--radius); background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    .scroller { flex: 0 1 auto; min-height: 0; overflow: hidden auto; border-radius: inherit; }
    .nothing { padding: 7px 11px; color: var(--faint); font-size: 12px; line-height: 15px; }
    .file { display: flex; align-items: center; gap: 9px; height: 29px; padding: 0 10px; border-bottom: 1px solid var(--line2); white-space: nowrap; cursor: default; user-select: none; }
    .file:last-child { border-color: transparent; }
    .file:hover { background: var(--hover); }
    .file.chosen { background: var(--accent-bg); }
    .file.going > .what { opacity: .5; }
    /* Il suo suggerimento non deve aprirsi insieme a quello del pulsante. */
    .what { display: flex; flex: 1; align-items: center; gap: 9px; align-self: stretch; min-width: 0; }
    .name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .folder { flex: 0 100 auto; min-width: 0; overflow: hidden; color: var(--faint); }
    .count { display: flex; flex: none; gap: 5px; margin-left: auto; font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .added { color: var(--up); }
    .removed { color: var(--bad); }
    /* Occupa sempre il suo posto, così il nome non si sposta quando compare. */
    .act { display: grid; flex: none; place-items: center; width: 22px; height: 22px; margin: 0 -5px 0 auto; padding: 0; border: 1px solid var(--line); border-radius: var(--radius-small); background: var(--surface); color: var(--text); opacity: 0; }
    .file:hover .act, .scroller:focus-visible .lead .act { opacity: 1; }
    .act:hover { border-color: var(--accent-line); background: var(--panel); color: var(--accent); }
    /* Si è appena spostata qui: un clic non vale ancora. */
    .file:hover .act.settling { opacity: .35; }
    .act app-icon { width: 13px; height: 13px; }
    .act[aria-disabled=true], .act[aria-disabled=true]:hover { border-color: transparent; background: none; color: var(--faint); cursor: default; }
  `,
})
export class FileList {
  readonly files = input.required<readonly FileItem[]>();
  readonly label = input.required<string>();
  /** Chiave del file scelto, se è in questo elenco. */
  readonly chosen = input.required<string | null>();
  /** I file scelti insieme a quello. */
  readonly picked = input<ReadonlySet<string>>(new Set());
  readonly action = input<FileAction | null>(null);
  /** Perché adesso l'azione non si può usare. */
  readonly locked = input('');
  /** Percorsi su cui un'operazione sta lavorando. */
  readonly going = input<ReadonlySet<string>>(new Set());
  /** Che cosa si legge se non ci sono file. */
  readonly nothing = input('');
  readonly choose = output<string>();
  readonly pick = output<{ keys: string[]; lead: string }>();
  /** typed: con la tastiera, quindi per i file scelti. */
  readonly act = output<{ keys: string[]; typed: boolean }>();
  protected readonly id = `files-${++lists}`;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly still = new Stillness(HEIGHT);
  private readonly sheet = viewChild.required<ElementRef<HTMLElement>>('sheet');
  private readonly scroller = viewChild.required(WindowScroller);
  protected readonly rows = new RowWindow(() => this.files().length, (n) => n * HEIGHT);
  /** La scelta vale subito, anche per un tasto che arriva prima che la pagina si ridisegni. */
  protected readonly choice = linkedSignal(() => ({ lead: this.chosen(), keys: this.picked() }));
  private readonly at = computed(() => this.files().findIndex((f) => f.key === this.choice().lead));
  protected readonly active = computed(() => { const { first, last } = this.rows.range(); return this.at() >= first && this.at() < last ? `${this.id}-${this.at()}` : null; });
  protected readonly shown = computed(() => {
    const { first, last } = this.rows.range();
    return this.files().slice(first, last).map((file, n) => {
      const { name, folder } = splitPath(file.path);
      const nested = isNested(file);
      const about = [file.path, nested ? 'un altro repository: da qui non si mette in stage' : file.old === undefined ? file.word : `${file.word}, prima ${file.old}`];
      const counts = file.added === null || file.removed === null ? [] : [`${plural(file.added, 'riga aggiunta', 'righe aggiunte')}, ${plural(file.removed, 'tolta', 'tolte')}`];
      return { ...file, index: first + n, name, nested, folder: shortFolder(folder), hint: [...about, ...counts].join('\n'), label: [...about, ...counts].join(', ') };
    });
  });

  /** Da dove si allarga la scelta con Maiusc. */
  private anchor: string | null = null;

  constructor() { afterRenderEffect({ read: () => { this.files(); untracked(() => this.place()); } }); }

  private top(): number { return this.sheet().nativeElement.getBoundingClientRect().top; }
  /** Da chiamare anche quando a spostarsi è ciò che sta sopra l'elenco. */
  place(): void { this.still.placed(this.top(), this.files().map((f, n) => [f.key, n * HEIGHT] as const)); }
  scrolled(): void { this.still.scrolled(this.top()); }

  focus(): void { this.host.nativeElement.querySelector<HTMLElement>('.scroller')!.focus(); }

  protected isChosen(key: string): boolean { const { lead, keys } = this.choice(); return key === lead || keys.has(key); }
  /** Il pulsante di una riga scelta insieme ad altre vale per tutte, e lo dice. */
  private keysFor(key: string): string[] { const { keys } = this.choice(); return keys.size > 1 && keys.has(key) ? [...keys] : [key]; }
  protected many(row: { key: string; name: string }): string { const { length } = this.keysFor(row.key); return length > 1 ? `i ${length} file scelti` : row.name; }

  protected arrive(): void {
    const first = this.files()[0];
    if (this.at() >= 0) this.scroller().scrollToRow(this.at()); else if (first) this.select([first.key], first.key);
  }

  private select(keys: string[], lead: string): void {
    this.choice.set({ lead, keys: new Set(this.action() ? keys : []) });
    if (this.action()) this.pick.emit({ keys, lead }); else this.choose.emit(lead);
  }

  /** Dalla riga da cui si è cominciato a quella data. */
  private range(to: number): string[] {
    const from = this.files().findIndex((f) => f.key === (this.anchor ?? this.choice().lead));
    const [low, high] = from < 0 ? [to, to] : [Math.min(from, to), Math.max(from, to)];
    return this.files().slice(low, high + 1).map((f) => f.key);
  }

  protected click(event: MouseEvent, index: number): void {
    const { key } = this.files()[index]!;
    if (this.action() && event.shiftKey) { this.anchor ??= this.choice().lead; this.select(this.range(index), key); return; }
    this.anchor = key;
    const picked = [...this.choice().keys];
    if (!this.action() || !(event.metaKey || event.ctrlKey) || this.at() < 0) { this.select([key], key); return; }
    if (!picked.includes(key)) { this.select([...picked, key], key); return; }
    const rest = picked.filter((k) => k !== key);
    if (rest.length) this.select(rest, this.choice().lead === key ? rest.at(-1)! : this.choice().lead!);
  }

  protected press(event: MouseEvent, key: string): void {
    event.stopPropagation();
    if (this.locked() || !this.still.ready(key, event)) return;
    const keys = this.keysFor(key);
    this.still.accepted(keys, event);
    this.act.emit({ keys, typed: false });
  }

  protected key(event: KeyboardEvent): void {
    const files = this.files();
    if (this.action() && files.length && !event.altKey) {
      if (event.key === ' ' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        const keys = files.map((f) => f.key).filter((key) => this.isChosen(key));
        if (!event.repeat && !this.locked() && keys.length) this.act.emit({ keys, typed: true });
        return;
      }
      if (event.key.toLowerCase() === 'a' && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
        event.preventDefault();
        this.select(files.map((f) => f.key), this.at() < 0 ? files[0]!.key : this.choice().lead!);
        return;
      }
    }
    const widen = this.action() !== null && event.shiftKey;
    const to = rowFor(widen ? new KeyboardEvent('keydown', { key: event.key }) : event, this.at(), files.length, this.rows.page());
    if (to === null) { if (event.key === ' ') event.preventDefault(); return; }
    event.preventDefault();
    const { key } = files[to]!;
    if (widen) { this.anchor ??= this.choice().lead; this.select(this.range(to), key); } else { this.anchor = key; this.select([key], key); }
    this.scroller().scrollToRow(to);
  }
}
