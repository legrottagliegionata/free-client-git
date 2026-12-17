import { Dialog } from '@angular/cdk/dialog';
import { Component, computed, inject } from '@angular/core';
import { plural } from '../core/repos';
import { Store } from '../core/store';
import { Runs, type FoundJob, type GroupRun } from '../core/runs';
import { GroupDialog } from '../overview/group-dialog';
import { jobState, runName } from '../overview/run-names';
import { Busy } from '../ui/busy';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { ShortcutsDialog, SHORTCUTS_DIALOG } from './shortcuts-dialog';

/** Riga in fondo: stato del server, lettura in corso, numeri del workspace, fetch automatico. */
@Component({
  selector: 'app-status-bar',
  imports: [Busy, Hint, Icon],
  template: `
    <span><span class="dot" [class.off]="store.offline()" [class.busy]="store.refreshing() && !store.offline()"></span>{{ state() }}</span>
    <span>{{ count() }}</span>
    @for (run of background(); track run) {
      <span class="run">
        <button type="button" [class.bad]="troubled(run)" (click)="groups.reopen(run)"><app-icon class="small" [name]="iconOf(run)" />{{ nameOf(run) }}</button>
        @if (run.ended()) { <button type="button" [attr.aria-label]="'Togli ' + nameOf(run)" appHint="Togli" (click)="runs.forget(run)"><app-icon class="small" name="x" /></button> }
        @else { <button type="button" [attr.aria-label]="'Annulla ' + nameOf(run)" appHint="Annulla" [appBusy]="run.cancelling()" (click)="runs.cancel(run)"><app-icon class="small" name="x" /></button> }
      </span>
    }
    @for (job of runs.others(); track job.info.id) {
      <span class="run">
        <button type="button" (click)="groups.openJob(job)"><app-icon class="small" [name]="job.ended ? 'info' : 'wait'" />{{ jobText(job) }}</button>
        @if (job.ended) { <button type="button" [attr.aria-label]="'Togli ' + jobText(job)" appHint="Togli" (click)="runs.forgetJob(job.info.id)"><app-icon class="small" name="x" /></button> }
        @else { <button type="button" [attr.aria-label]="'Annulla ' + jobText(job)" appHint="Annulla" (click)="cancelJob(job)"><app-icon class="small" name="x" /></button> }
      </span>
    }
    <span class="unseen" role="status">{{ finished() }}</span>
    <span class="grow"></span>
    <span><app-icon class="small" name="sync" />{{ fetching() }}</span>
    <button type="button" class="button bare small" aria-label="Scorciatoie da tastiera" appHint="Scorciatoie da tastiera" (click)="shortcuts()"><app-icon name="keyboard" /></button>
  `,
  styles: `
    :host { display: flex; flex: none; align-items: center; gap: 16px; height: 26px; padding: 0 12px; border-top: 1px solid var(--line); background: var(--chrome); color: var(--muted); font-size: 11.5px; white-space: nowrap; }
    span { display: flex; align-items: center; gap: 6px; }
    .run { gap: 0; }
    .run button { display: flex; align-items: center; gap: 6px; height: 20px; padding: 0 6px; border: 0; border-radius: 5px; background: none; color: var(--accent); font-weight: 600; }
    .run button:hover { background: var(--hover); }
    .run button + button { padding: 0 4px; color: var(--muted); }
    .run .bad { color: var(--bad); }
    .button.small { width: 24px; height: 22px; margin-right: -6px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ready); }
    .dot.busy { background: var(--accent); }
    .dot.off { background: var(--bad); }
  `,
})
export class StatusBar {
  protected readonly store = inject(Store);
  protected readonly runs = inject(Runs);
  protected readonly groups = inject(GroupDialog);
  protected readonly nameOf = runName;
  protected readonly jobText = jobState;
  private readonly dialog = inject(Dialog);
  protected shortcuts(): void { this.dialog.open(ShortcutsDialog, SHORTCUTS_DIALOG); }
  protected async cancelJob(job: FoundJob): Promise<void> {
    const problem = await this.runs.cancelJob(job.info.id);
    if (problem) this.store.notice.set(problem);
  }
  /** Le azioni di gruppo che nessuna finestra sta mostrando: in corso, o finite e non ancora guardate. */
  protected readonly background = computed(() => this.runs.mine().filter((run) => !run.shown()));
  /** Letto ad alta voce quando finisce un'azione la cui finestra è chiusa. */
  protected readonly finished = computed(() => this.background().filter((run) => run.ended()).map(runName).join(', '));
  protected troubled(run: GroupRun): boolean { return run.refused() !== null || (run.ended() && run.outcomes().failed > 0); }
  /** Senza un esito non si fa finta che sia andata bene, né male. */
  protected iconOf(run: GroupRun): IconName { return !run.ended() ? 'wait' : this.troubled(run) ? 'warn' : run.outcomes().silent ? 'info' : 'check'; }
  protected readonly state = computed(() => (this.store.offline() ? 'Non collegato' : this.store.refreshing() ? 'Lettura in corso' : 'Pronto'));
  protected readonly count = computed(() => {
    if (!this.store.loaded()) return '';
    const repos = this.store.repos();
    const worktrees = repos.filter((r) => r.main !== null).length;
    return [`${repos.length - worktrees} repository`, ...(worktrees ? [plural(worktrees, 'worktree', 'worktree')] : [])].join(', ');
  });
  protected readonly fetching = computed(() => {
    const minutes = this.store.active()?.autoFetchMinutes ?? null;
    return minutes === null ? 'Fetch automatico spento' : `Fetch automatico ogni ${plural(minutes, 'minuto', 'minuti')}`;
  });
}
