import { Dialog } from '@angular/cdk/dialog';
import { Component, computed, effect, inject } from '@angular/core';
import { plural } from '../core/repos';
import { Store } from '../core/store';
import { Ops, type OpRun } from '../core/ops';
import { Runs, type FoundJob, type GroupRun } from '../core/runs';
import { titleOf } from '../core/repos';
import { describeRun, runningText } from '../repo/op-words';
import { RepoViews } from '../repo/repo-view';
import { GroupDialog } from '../overview/group-dialog';
import { jobState, runName } from '../overview/run-names';
import { Busy } from '../ui/busy';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { ShortcutsDialog, SHORTCUTS_DIALOG } from './shortcuts-dialog';

const SUCCESS_MS = 5_000;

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
    @for (run of elsewhere(); track run) {
      <span class="run">
        <button type="button" [class.bad]="toneOf(run) === 'bad'" (click)="goTo(run)"><app-icon class="small" [name]="run.ended() ? looks[toneOf(run)] : 'wait'" />{{ textOf(run) }}</button>
        @if (run.ended()) { <button type="button" [attr.aria-label]="'Togli ' + textOf(run)" appHint="Togli" (click)="ops.dismiss(run)"><app-icon class="small" name="x" /></button> }
        @else { <button type="button" [attr.aria-label]="'Interrompi ' + textOf(run)" appHint="Interrompi" [appBusy]="run.cancelling()" (click)="ops.cancel(run)"><app-icon class="small" name="x" /></button> }
      </span>
    }
    @for (job of others(); track job.info.id) {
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
  protected readonly ops = inject(Ops);
  private readonly views = inject(RepoViews);
  protected readonly looks = { ok: 'check', bad: 'warn', doubt: 'info' } as const;
  protected readonly nameOf = runName;
  protected readonly jobText = jobState;
  private readonly dialog = inject(Dialog);
  protected shortcuts(): void { this.dialog.open(ShortcutsDialog, SHORTCUTS_DIALOG); }
  protected async cancelJob(job: FoundJob): Promise<void> {
    const problem = await this.runs.cancelJob(job.info.id);
    if (problem) this.store.notice.set(problem);
  }
  /** Le operazioni sui singoli repository: in corso, ovunque siano; finite, solo se la loro tab non si vede. */
  protected readonly elsewhere = computed(() => this.ops.list().filter((run) => run.operation !== null && (run.ended() ? !this.seen(run) : run.slow())));
  private near(run: OpRun): boolean { return run.ws === this.store.active()?.id && run.repo === this.store.activeTab(); }
  /** L'esito si vede dove l'operazione è partita: quello di un commit sta nel riquadro delle modifiche, che può non essere aperto. */
  private seen(run: OpRun): boolean { return this.near(run) && (run.place === 'top' || this.views.of(run.ws, run.repo).panel() === 'changes'); }
  /** Le altre, di cui questa scheda non sa nulla, si aprono in una finestra. */
  protected readonly others = computed(() => { const mine = new Set(this.ops.list().filter((run) => run.operation !== null).map((run) => run.job())); return this.runs.others().filter((job) => !mine.has(job.info.id)); });
  private about(run: OpRun) { return { operation: run.operation, kind: run.kind, job: run.job() }; }
  constructor() {
    // Un successo di cui la tab è già aperta se ne va da solo, come lì; quello di un'altra tab aspetta che la si guardi.
    effect((clean) => {
      const past = this.elsewhere().filter((run) => run.ended() && this.near(run) && this.toneOf(run) === 'ok');
      const leaving = past.length ? setTimeout(() => { for (const run of past) this.ops.dismiss(run); }, SUCCESS_MS) : undefined;
      clean(() => clearTimeout(leaving));
    });
  }

  protected toneOf(run: OpRun): 'ok' | 'bad' | 'doubt' { return describeRun(this.about(run), run.outcome(), '').tone; }
  protected textOf(run: OpRun): string {
    const { name, place } = titleOf(this.store.reposOf(run.ws), run.repo);
    const where = `${name} ${place}`.trim();
    return run.ended() ? `${where}: ${describeRun(this.about(run), run.outcome(), '').title}` : `${runningText(this.about(run))} di ${where}`;
  }
  protected goTo(run: OpRun): void {
    this.store.selectWorkspace(run.ws);
    if (run.place !== 'top') this.views.of(run.ws, run.repo).panel.set('changes');
    this.store.openRepo(run.repo);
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
