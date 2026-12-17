import { Component, computed, effect, ElementRef, inject, input, signal, untracked, viewChild, viewChildren } from '@angular/core';
import type { BranchInfo, RepoStatus } from '../../../../shared/api';
import { Ops, type OpRun } from '../core/ops';
import { plural } from '../core/repos';
import { Badge } from '../ui/badge';
import { Empty } from '../ui/empty';
import { QUIET_MS } from '../ui/phase-guard';
import { CommitForm } from './commit-form';
import { FileList, type FileAction } from './file-list';
import { isNested, pathsOf, type FileItem } from './files';
import { JobOutput } from './job-output';
import { busyReason } from './op-words';
import type { RepoView } from './repo-view';

const STAGE: FileAction = { icon: 'plus', verb: 'Metti in stage' };
const UNSTAGE: FileAction = { icon: 'minus', verb: 'Togli dallo stage' };
/** Righe che un elenco mostra comunque, quando lo spazio non basta per tutti. */
const LEAST = 3;
const ROW = 29;

interface Group { key: 'conflicts' | 'unstaged' | 'staged'; title: string; files: readonly FileItem[]; action: FileAction | null; all: string; nothing: string }

/** I file modificati, fuori e dentro lo stage, e il commit. */
@Component({
  selector: 'app-changes',
  imports: [Badge, CommitForm, Empty, FileList, JobOutput],
  template: `
    <div class="lists">
      @for (group of groups(); track group.key) {
        <h2>{{ group.title }}<app-badge [tone]="group.key === 'conflicts' ? 'bad' : 'neutral'">{{ group.files.length }}</app-badge><span class="grow"></span>
          @if (group.action && stageable(group).length) { <button type="button" class="button quiet" [attr.aria-disabled]="locked() ? true : null" (click)="actOn(group)">{{ several(group) || group.all }}</button> }</h2>
        @if (group.key === 'conflicts') { <p class="about">Per ora i conflitti si risolvono in uno strumento esterno: poi il file passa in stage.</p> }
        <app-file-list [files]="group.files" [label]="group.title" [chosen]="view().file()?.key ?? null" [picked]="view().picks()" [action]="group.action" [locked]="locked()" [going]="going()" [nothing]="group.nothing" [style.min-height.px]="least(group)"
          (choose)="view().choose($event)" (pick)="view().pickFiles($event.keys, $event.lead)" (act)="act(group, $event.keys, $event.typed)" />
      } @empty {
        <app-empty class="compact" icon="check" heading="Nessuna modifica"><p>{{ view().unborn() ? 'I file che aggiungi al repository compariranno qui.' : 'I file sono uguali all’ultimo commit.' }}</p></app-empty>
      }
    </div>
    @for (run of said(); track run) { <app-job-output [run]="run" (again)="again($event)" /> }
    <app-commit-form [view]="view()" [status]="status()" [branch]="branch()" />
  `,
  styles: `
    :host { display: flex; flex: 1; flex-direction: column; gap: 10px; min-height: 0; padding: 0 10px 10px; overflow: hidden auto; }
    /* Titolo e tre righe restano comunque: prima si accorcia l'output, poi il messaggio. */
    .lists { display: flex; flex: 1 0 122px; flex-direction: column; margin: 0 -10px; padding: 0 10px 1px; overflow: hidden auto; }
    h2 { display: flex; flex: none; align-items: center; gap: 7px; height: 34px; padding: 0 0 0 2px; font-size: 12.5px; }
    app-file-list + h2 { margin-top: 6px; }
    h2 .button[aria-disabled=true] { opacity: .6; }
    .about { flex: none; margin: -2px 2px 8px; color: var(--muted); font-size: 12px; }
    app-file-list { flex: 0 1 auto; }
    app-empty { flex: 1; }
    app-job-output { flex: 0 100 auto; }
  `,
})
export class Changes {
  readonly view = input.required<RepoView>();
  readonly status = input.required<RepoStatus | null>();
  readonly branch = input.required<BranchInfo | undefined>();
  private readonly ops = inject(Ops);
  private readonly quiet = inject(QUIET_MS);
  private readonly lists = viewChildren(FileList);
  private readonly form = viewChild.required(CommitForm);

  private readonly run = computed(() => this.ops.current(this.view().ws, this.view().repo));
  protected readonly locked = computed(() => busyReason(this.run()));
  protected readonly going = computed<ReadonlySet<string>>(() => { const operation = this.run()?.operation; return new Set(operation && 'paths' in operation ? operation.paths : []); });
  /** Ciò che riguarda questo riquadro: un'operazione breve si vede solo se dura, o se non riesce. */
  protected readonly said = computed(() => (['files', 'commit'] as const).map((place) => this.ops.at(this.view().ws, this.view().repo, place)).filter((run) => run !== null && (run.slow() || run.ended())).map((run) => run!));

  protected readonly groups = computed<Group[]>(() => {
    const { conflicts, unstaged, staged } = this.view().changes();
    if (!conflicts.length && !unstaged.length && !staged.length) return [];
    return [
      ...(conflicts.length ? [{ key: 'conflicts' as const, title: 'In conflitto', files: conflicts, action: null, all: '', nothing: '' }] : []),
      { key: 'unstaged', title: 'Non in stage', files: unstaged, action: STAGE, all: 'Tutti in stage', nothing: conflicts.length ? 'Nessun altro file modificato.' : 'Tutte le modifiche sono in stage.' },
      { key: 'staged', title: 'In stage', files: staged, action: UNSTAGE, all: 'Togli tutti', nothing: 'Vuoto: nel commit va solo ciò che è in stage.' },
    ];
  });

  protected least({ files, nothing }: Group): number { return files.length ? Math.min(LEAST, files.length) * ROW : nothing ? ROW : 0; }
  protected stageable(group: Group): readonly FileItem[] { return group.files.filter((f) => !isNested(f)); }
  private picked(group: Group): readonly FileItem[] { const picks = this.view().picks(); return this.stageable(group).filter((f) => picks.has(f.key)); }
  /** Con più file scelti il pulsante del titolo vale per loro, e lo dice. */
  protected several(group: Group): string { const { length } = this.picked(group); return length > 1 ? `${group.action!.verb} ${plural(length, 'file', 'file')}` : ''; }
  protected actOn(group: Group): void { if (!this.view().unsettled('list', this.quiet)) this.send(group, this.several(group) ? this.picked(group) : this.stageable(group)); }
  protected act(group: Group, keys: readonly string[], typed: boolean): void {
    // Chi preme Spazio in fretta è già al file dopo: si aspetta che quello prima sia entrato, e si agisce su ciò che è scelto allora.
    if (typed && this.run()?.place === 'files') { this.waiting.update((w) => ({ key: group.key, count: w?.key === group.key ? w.count + 1 : 1 })); return; }
    if (typed && this.view().unsettled('list', this.quiet)) return;
    this.send(group, group.files.filter((f) => keys.includes(f.key)));
  }
  private readonly waiting = signal<{ key: Group['key']; count: number } | null>(null);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    effect(() => {
      const waiting = this.waiting();
      if (!waiting || this.run()) return;
      untracked(() => {
        const group = this.groups().find((g) => g.key === waiting.key);
        const files = group ? this.picked(group) : [];
        // Dopo un errore, o se intanto si è passati ad altro, non si prosegue da soli.
        const still = files.length > 0 && this.ops.at(this.view().ws, this.view().repo, 'files') === null && this.host.nativeElement.querySelector('.lists')!.contains(document.activeElement);
        this.waiting.set(still && waiting.count > 1 ? { ...waiting, count: waiting.count - 1 } : null);
        if (still) this.send(group!, files);
      });
    });
  }

  /** Solo i percorsi indicati, mai "tutto": ciò che è comparso dopo l'ultima lettura l'utente non l'ha visto. */
  private send(group: Group, files: readonly FileItem[]): void {
    const view = this.view();
    const some = files.filter((f) => !isNested(f));
    const paths = pathsOf(some);
    if (!paths.length) return;
    view.act(paths);
    this.ops.start(view.ws, view.repo, { op: group.key === 'staged' ? 'unstage' : 'stage', paths, seen: some.map((f) => view.seen(f)) }, 'files');
  }

  /** Riprova con gli stessi file, se ci sono ancora, e come si vedono adesso. */
  protected again({ operation }: OpRun): void {
    if (operation?.op !== 'stage' && operation?.op !== 'unstage') return;
    const group = this.groups().find((g) => g.key === (operation.op === 'stage' ? 'unstaged' : 'staged'));
    if (group) this.send(group, group.files.filter((f) => operation.paths.includes(f.path)));
  }

  focus(): void { this.lists()[0]?.focus(); }
  focusMessage(): void { this.form().focus(); }
}
