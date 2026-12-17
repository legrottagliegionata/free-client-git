import { DialogRef } from '@angular/cdk/dialog';
import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { GroupAction, GroupTarget } from '../../../../shared/api';
import { Clock, lasting } from '../core/clock';
import { titleOf } from '../core/repos';
import { Runs, type FoundJob } from '../core/runs';
import { Store } from '../core/store';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { PhaseGuard } from '../ui/phase-guard';
import { jobName, UNKNOWN } from './run-names';

const ACTIONS: readonly string[] = ['fetch', 'pull', 'push'] satisfies GroupAction[];

/** Operazione su un solo repository partita prima di ricaricare la pagina: si può annullare, ma non se ne conoscerà l'esito. */
@Component({
  selector: 'app-found-job',
  imports: [Busy, Empty, Hint, Icon],
  template: `
    <header class="dialog-head">
      <div class="grow"><h1 id="group-title">{{ name() }}</h1><p role="status">{{ state() }}</p></div>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="dialog.close()"><app-icon name="x" /></button>
    </header>
    @if (problem(); as text) { <p class="strip" role="alert"><app-icon name="warn" /><span>{{ text }}</span></p> }
    <app-empty [icon]="ended() ? 'info' : 'wait'" [heading]="ended() ? state() : 'In corso da ' + since()">
      <p>È partita prima di ricaricare questa finestra, o da un’altra: qui il suo esito non arriva. Lo stato dei repository si aggiorna da solo.</p>
      <p class="names">{{ names() }}</p>
    </app-empty>
    <footer class="dialog-foot">
      <button type="button" class="button" (click)="dialog.close()">Chiudi</button>
      @if (!ended()) { <button type="button" class="button" [appBusy]="stopping()" (click)="stop()"><app-icon name="x" />Annulla</button> }
      @else if (action(); as again) { <button type="button" class="button" (click)="preview.emit({ action: again, targets: targets() })"><app-icon name="reload" />Riapri l’anteprima</button> }
      <span class="grow"></span>
    </footer>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    h1:focus { outline: none; }
    app-empty { flex: 1; min-height: 190px; background: var(--panel2); }
    app-empty p { max-width: 460px; }
    .names { margin-top: 6px; color: var(--text); }
    .strip { display: flex; flex: none; align-items: center; gap: 10px; padding: 10px 20px; background: var(--bad-bg); color: var(--bad); }
  `,
})
export class FoundJobPanel {
  protected readonly dialog = inject(DialogRef);
  private readonly runs = inject(Runs);
  private readonly store = inject(Store);
  private readonly clock = inject(Clock);
  readonly job = input.required<FoundJob>();
  readonly preview = output<{ action: GroupAction; targets: GroupTarget[] }>();
  protected readonly stopping = signal(false);
  protected readonly problem = signal<string | null>(null);

  protected readonly ended = computed(() => this.runs.others().find((other) => other.info.id === this.job().info.id)?.ended ?? true);
  protected readonly name = computed(() => jobName(this.job()));
  protected readonly state = computed(() => (this.ended() ? `Finita: ${UNKNOWN}` : 'In corso'));
  protected readonly since = computed(() => lasting(this.job().info.started, this.clock.now()));
  protected readonly names = computed(() => this.job().info.repos.map((id) => titleOf(this.store.reposOf(this.job().ws), id).name).join(', '));
  /** Solo per ciò che ha un'anteprima. */
  protected readonly action = computed(() => ACTIONS.find((a) => a === this.job().info.kind) as GroupAction | undefined);
  protected readonly targets = computed(() => this.job().info.repos.map((repo): GroupTarget => ({ repo, ref: null, sha: null })));

  constructor() { new PhaseGuard(this.ended); }

  protected async stop(): Promise<void> {
    this.stopping.set(true);
    this.problem.set(null);
    const problem = await this.runs.cancelJob(this.job().info.id);
    this.stopping.set(false);
    if (!this.ended()) this.problem.set(problem);
  }
}
