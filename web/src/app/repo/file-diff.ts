import { Component, computed, input, output } from '@angular/core';
import { plural } from '../core/repos';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { diffRows } from './diff-rows';
import { DiffView } from './diff-view';
import { FileLetter } from './file-letter';
import { noFiles, splitPath } from './files';
import type { RepoView } from './repo-view';

/** Riquadro in basso: il file scelto e le sue differenze. */
@Component({
  selector: 'app-file-diff',
  imports: [DiffView, Empty, FileLetter, Hint, Icon],
  template: `
    @if (file(); as it) {
      <header>
        <app-file-letter [letter]="it.letter" [tone]="it.tone" />
        <h2 [appHint]="it.hint">{{ it.name }}<span class="unseen">, {{ it.word }}</span></h2>
        <span class="folder">{{ it.folder }}</span>
        @if (it.old) { <span class="folder">prima {{ it.old }}</span> }
        <span class="grow"></span>
        @if (count(); as n) { <span class="count" role="img" [attr.aria-label]="n.about">@if (n.added) { <span class="added">+{{ n.added }}</span> } @if (n.removed) { <span class="removed">−{{ n.removed }}</span> }</span> }
      </header>
      <ng-content />
      @if (view().diff.stale(); as why) {
        <p class="strip" role="alert"><app-icon name="warn" /><span>Le differenze non sono aggiornate. {{ why }}</span><button type="button" class="button small" (click)="view().readDiff(true)"><app-icon name="reload" />Riprova</button></p>
      }
      @if (shown()) {
        <app-diff-view [diff]="shown()!" [path]="it.path" [subject]="it.subject" [hunkAction]="hunkAction()" [hunkIcon]="staged() ? 'minus' : 'plus'" [busy]="busy() || !view().diffReady() || view().diff.busy()" [acting]="acting()" [failed]="failed()" (hunk)="hunk.emit($event)" [attr.aria-busy]="view().diff.busy() || null" />
      } @else if (view().diff.error(); as why) {
        <app-empty class="compact" icon="warn" heading="Le differenze non si riescono a leggere" role="alert"><p>{{ why }}</p><button type="button" class="button small again" (click)="view().readDiff()"><app-icon name="reload" />Riprova</button></app-empty>
      } @else {
        <p class="unseen" role="status">Lettura delle differenze…</p>
        <div class="waiting" aria-hidden="true">@for (width of bones; track $index) { <span class="bone" [style.width.%]="width"></span> }</div>
      }
    } @else if (view().shown()) {
      <app-empty class="compact" icon="file" heading="Nessun file"><p>{{ nothing() }}</p></app-empty>
    } @else if (view().detail.busy()) {
      <div class="waiting" aria-hidden="true">@for (width of bones; track $index) { <span class="bone" [style.width.%]="width"></span> }</div>
    }
  `,
  styles: `
    :host { display: flex; flex: none; flex-direction: column; min-width: 0; overflow: hidden; background: var(--panel); }
    header { display: flex; flex: none; align-items: center; gap: 8px; height: 34px; padding: 0 14px; border-bottom: 1px solid var(--line); background: var(--panel2); color: var(--faint); font-size: 11.5px; white-space: nowrap; }
    h2 { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--text); font-size: 11.5px; font-weight: 620; text-overflow: ellipsis; }
    .folder { flex: 0 10 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .count { display: flex; flex: none; gap: 6px; font-weight: 620; font-variant-numeric: tabular-nums; }
    .added { color: var(--up); }
    .removed { color: var(--bad); }
    /* Compare solo se l'attesa si nota. */
    .waiting { display: grid; gap: 11px; padding: 14px; animation: late 150ms step-end; }
    @keyframes late { from { opacity: 0; } }
    .again { margin-top: 8px; }
    app-empty { flex: 1; }
  `,
})
export class FileDiff {
  readonly view = input.required<RepoView>();
  readonly hunkAction = input<string | null>(null);
  /** Un'operazione è in corso: i blocchi si guardano ma non si usano. Vale anche mentre ciò che si vede non è aggiornato. */
  readonly busy = input(false);
  /** Di breve durata: i clic sui blocchi si ricordano. */
  readonly acting = input(false);
  readonly failed = input(false);
  readonly hunk = output<number>();
  protected readonly bones = [42, 61, 35, 70, 52];
  protected readonly nothing = computed(() => noFiles(this.view().shown()?.parents.length ?? 0));

  /** Il file di cui si vedono le differenze; quello scelto, finché le sue non arrivano. */
  protected readonly file = computed(() => {
    const file = this.view().diff.value()?.file ?? this.view().file();
    if (!file) return null;
    const from = 'sha' in file.source ? file.source.sha : String(file.source.staged);
    return { ...file, ...splitPath(file.path), subject: `${from} ${file.path}`, hint: [file.path, file.word].join('\n') };
  });
  /** Di una rinomina il server controllerebbe il blocco contro un'altra versione delle differenze: si mette in stage solo per intero. */
  protected readonly shown = computed(() => { const diff = this.view().diff.value(); return diff && (diff.file.old === undefined ? diff.view : { ...diff.view, hunkable: false }); });
  protected readonly staged = computed(() => { const source = this.file()?.source; return source !== undefined && 'staged' in source && source.staged; });
  protected readonly count = computed(() => {
    const diff = this.view().diff.value()?.view;
    if (!diff || !diff.hunks.length || diff.truncated) return null;
    const { added, removed } = diffRows(diff);
    return { added, removed, about: `${plural(added, 'riga aggiunta', 'righe aggiunte')}, ${plural(removed, 'tolta', 'tolte')}` };
  });
}
