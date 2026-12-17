import { Component, computed, ElementRef, inject, input, output, viewChild } from '@angular/core';
import { plural } from '../core/repos';
import { Hint } from '../ui/hint';
import { RowWindow, WindowScroller } from '../ui/window';
import { FileLetter } from './file-letter';
import { shortFolder, splitPath, type FileItem } from './files';
import { rowFor } from './list-keys';

const HEIGHT = 29;
let lists = 0;

/** Elenco di file da cui se ne sceglie uno. Occupa solo lo spazio che gli serve, e anche con migliaia di file resta leggero. */
@Component({
  selector: 'app-file-list',
  imports: [FileLetter, Hint, WindowScroller],
  template: `
    <div class="scroller" role="listbox" tabindex="0" [attr.aria-label]="label()" [appWindow]="rows" [attr.aria-activedescendant]="active()" [style.max-height.px]="rows.total()" (keydown)="key($event)" (focus)="arrive()">
      <div class="sheet" role="presentation" [style.height.px]="rows.total()">
        <div role="presentation" [style.transform]="'translateY(' + rows.start() + 'px)'">
          @for (row of shown(); track row.key) {
            <div class="file" role="option" [id]="id + '-' + row.index" [class.chosen]="row.key === chosen()" [attr.aria-selected]="row.key === chosen()" [attr.aria-label]="row.label" [attr.aria-posinset]="row.index + 1" [attr.aria-setsize]="files().length"
              [appHint]="row.hint" (click)="choose.emit(row.key)">
              <app-file-letter [letter]="row.letter" [tone]="row.tone" /><span class="name">{{ row.name }}</span><span class="folder">{{ row.folder }}</span>
              @if (row.added !== null) { <span class="count">@if (row.added) { <span class="added">+{{ row.added }}</span> } @if (row.removed) { <span class="removed">−{{ row.removed }}</span> }</span> }
            </div>
          }
        </div>
      </div>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; overflow: hidden; border-radius: var(--radius); background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    .scroller { flex: 0 1 auto; min-height: 0; overflow: hidden auto; border-radius: inherit; }
    .scroller:focus-visible { outline-offset: -2px; }
    .file { display: flex; align-items: center; gap: 9px; height: 29px; padding: 0 10px; border-bottom: 1px solid var(--line2); white-space: nowrap; cursor: default; }
    .file:last-child { border-color: transparent; }
    .file:hover { background: var(--hover); }
    .file.chosen { background: var(--accent-bg); }
    .name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .folder { flex: 0 100 auto; min-width: 0; overflow: hidden; color: var(--faint); }
    .count { display: flex; flex: none; gap: 5px; margin-left: auto; font-size: 11.5px; font-variant-numeric: tabular-nums; }
    .added { color: var(--up); }
    .removed { color: var(--bad); }
  `,
})
export class FileList {
  readonly files = input.required<readonly FileItem[]>();
  readonly label = input.required<string>();
  /** Chiave del file scelto, se è in questo elenco. */
  readonly chosen = input.required<string | null>();
  readonly choose = output<string>();
  protected readonly id = `files-${++lists}`;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly scroller = viewChild.required(WindowScroller);
  protected readonly rows = new RowWindow(() => this.files().length, (n) => n * HEIGHT);
  private readonly at = computed(() => this.files().findIndex((f) => f.key === this.chosen()));
  protected readonly active = computed(() => { const { first, last } = this.rows.range(); return this.at() >= first && this.at() < last ? `${this.id}-${this.at()}` : null; });
  protected readonly shown = computed(() => {
    const { first, last } = this.rows.range();
    return this.files().slice(first, last).map((file, n) => {
      const { name, folder } = splitPath(file.path);
      const about = [file.path, file.old === undefined ? file.word : `${file.word}, prima ${file.old}`];
      const counts = file.added === null || file.removed === null ? [] : [`${plural(file.added, 'riga aggiunta', 'righe aggiunte')}, ${plural(file.removed, 'tolta', 'tolte')}`];
      return { ...file, index: first + n, name, folder: shortFolder(folder), hint: [...about, ...counts].join('\n'), label: [...about, ...counts].join(', ') };
    });
  });

  focus(): void { this.host.nativeElement.querySelector<HTMLElement>('.scroller')!.focus(); }

  protected arrive(): void {
    const first = this.files()[0];
    if (this.at() >= 0) this.scroller().scrollToRow(this.at()); else if (first) this.choose.emit(first.key);
  }

  protected key(event: KeyboardEvent): void {
    const to = rowFor(event, this.at(), this.files().length, this.rows.page());
    if (to === null) return;
    event.preventDefault();
    this.choose.emit(this.files()[to]!.key);
    this.scroller().scrollToRow(to);
  }
}
