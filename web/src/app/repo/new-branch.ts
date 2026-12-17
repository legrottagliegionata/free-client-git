import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { ago, Clock } from '../core/clock';
import { Ops, type OpRun } from '../core/ops';
import { Store } from '../core/store';
import { Busy } from '../ui/busy';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { PhaseGuard } from '../ui/phase-guard';
import { nameProblem } from './branch-names';
import { JobOutput } from './job-output';
import { refName } from './labels';
import { busyReason } from './op-words';
import type { RepoView } from './repo-view';

const DAY_MS = 86_400_000;
export const NEW_BRANCH_DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '480px', maxWidth: '94vw', ariaLabelledBy: 'new-branch-title', autoFocus: '#new-branch-name' } as const;

/** Nome e punto di partenza di un branch nuovo; creandolo ci si passa. */
@Component({
  selector: 'app-new-branch',
  imports: [Busy, Hint, Icon, JobOutput],
  template: `
    <header class="dialog-head"><div class="grow"><h1 id="new-branch-title">Nuovo branch</h1><p>Nasce qui e diventa quello attivo. Sul remoto non cambia nulla.</p></div>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="dialog.close()"><app-icon name="x" /></button></header>
    <form class="content" id="new-branch-form" (submit)="$event.preventDefault(); create()">
      <label for="new-branch-name">Nome</label>
      <input #field id="new-branch-name" class="field" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" [value]="name()" [attr.aria-invalid]="problem() ? true : null" aria-describedby="new-branch-problem" (input)="name.set(field.value)">
      <p id="new-branch-problem" role="status" [class.error]="problem()">{{ problem() || note() }}</p>
      <label for="new-branch-from">A partire da</label>
      <select #choice id="new-branch-from" class="select" [value]="from()" (change)="picked.set(choice.value)">
        @for (group of starts(); track group.label) { <optgroup [label]="group.label">@for (ref of group.refs; track ref) { <option [value]="ref" [selected]="ref === from()">{{ nameOf(ref) }}</option> }</optgroup> }
      </select>
      @if (old(); as text) {
        <p class="aside"><app-icon name="wait" /><span>{{ text }} <button type="button" class="link" [disabled]="busy()" (click)="fetch()">{{ fetching() ? 'Fetch in corso…' : 'Fai fetch adesso' }}</button></span></p>
      }
      @if (view.changes().unstaged.length + view.changes().staged.length) { <p class="aside"><app-icon name="edit" /><span>Le modifiche in corso ti seguono nel branch nuovo; se git non può portarle, non cambia nulla.</span></p> }
      @if (failed(); as run) { <app-job-output [run]="run" [plain]="true" /> }
    </form>
    <footer class="dialog-foot">
      <p class="muted grow" role="status">{{ waiting() }}</p>
      <button type="button" class="button" (click)="dialog.close()">Annulla</button>
      <button type="submit" form="new-branch-form" class="button primary" [appBusy]="creating()" [disabled]="!name() || problem() !== '' || !from() || fetching() || waiting() !== ''"><app-icon name="branch" />Crea il branch</button>
    </footer>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    .content { display: grid; gap: 6px; min-height: 0; overflow-y: auto; padding: 16px 20px 20px; }
    label { font-weight: 620; }
    .field { font: 13px var(--mono); }
    .select { width: 100%; }
    #new-branch-problem { min-height: 17px; margin-bottom: 4px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
    #new-branch-problem.error { color: var(--bad); }
    .aside { display: flex; gap: 8px; margin-top: 6px; color: var(--muted); font-size: 12px; }
    .aside app-icon { margin-top: 1px; }
    .link { padding: 0; border: 0; border-radius: 4px; background: none; color: var(--accent); font-weight: 600; }
    .link:hover { text-decoration: underline; }
    .link:disabled { color: var(--muted); text-decoration: none; cursor: default; }
    app-job-output { margin-top: 8px; }
    .dialog-foot p { font-size: 12px; }
  `,
})
export class NewBranch {
  protected readonly dialog = inject(DialogRef);
  protected readonly view = inject<RepoView>(DIALOG_DATA);
  private readonly store = inject(Store);
  private readonly ops = inject(Ops);
  private readonly clock = inject(Clock);
  protected readonly name = signal('');
  protected readonly picked = signal<string | null>(null);
  protected readonly job = signal<OpRun | null>(null);
  private readonly status = computed(() => this.store.status().get(this.view.repo));
  private readonly refs = computed(() => this.view.log.refs());

  protected readonly problem = computed(() => (this.name() ? nameProblem(this.name(), this.refs()) : ''));
  protected readonly note = computed(() => {
    const there = this.name() && this.refs().find((r) => /^refs\/remotes\//.test(r) && refName(r).replace(/^[^/]*\//, '') === this.name());
    return there ? `Sul remoto c’è già ${refName(there)}: per lavorare su quello sceglilo dal menù dei branch.` : '';
  });
  protected readonly starts = computed(() => {
    const { integration, branch } = this.status() ?? {};
    const refs = this.refs();
    const first = [integration, branch ? `refs/heads/${branch}` : null].filter((r): r is string => !!r && refs.includes(r));
    const rest = refs.filter((r) => !first.includes(r));
    return [{ label: 'Consigliati', refs: first }, { label: 'Branch locali', refs: rest.filter((r) => r.startsWith('refs/heads/')) }, { label: 'Branch remoti', refs: rest.filter((r) => r.startsWith('refs/remotes/')) }].filter((g) => g.refs.length);
  });
  protected readonly from = computed(() => { const picked = this.picked(); return picked !== null && this.refs().includes(picked) ? picked : this.starts()[0]?.refs[0] ?? ''; });
  /** Un punto di partenza sul remoto vale quanto l'ultimo fetch. */
  protected readonly old = computed(() => {
    const at = this.status()?.lastFetch ?? null;
    if (!this.from().startsWith('refs/remotes/')) return '';
    if (at === null) return `${refName(this.from())} potrebbe non essere aggiornato: non risulta nessun fetch.`;
    return this.clock.now() - at > DAY_MS ? `${refName(this.from())} è quello dell’ultimo fetch, ${ago(at, this.clock.now())}.` : '';
  });
  protected readonly busy = computed(() => this.ops.current(this.view.ws, this.view.repo) !== null);
  protected readonly waiting = computed(() => { const run = this.ops.current(this.view.ws, this.view.repo); return run !== this.job() ? busyReason(run) : ''; });
  protected readonly fetching = computed(() => this.busy() && this.job()?.kind === 'fetch');
  protected readonly creating = computed(() => this.busy() && this.job()?.kind === 'createBranch');
  protected readonly failed = computed(() => { const run = this.job(); return run?.ended() && !(run.outcome()?.ok && !run.outcome()?.check) ? run : null; });

  constructor() {
    new PhaseGuard(() => null);
    effect(() => {
      const run = this.job();
      if (run?.kind === 'createBranch' && run.outcome()?.ok && !run.busy()) untracked(() => this.dialog.close());
    });
  }

  protected nameOf(ref: string): string { return `${refName(ref)}${ref === this.status()?.integration ? ' (integrazione)' : ref === `refs/heads/${this.status()?.branch}` ? ' (attivo)' : ''}`; }
  protected fetch(): void { this.job.set(this.ops.start(this.view.ws, this.view.repo, { op: 'fetch' }, 'top')); }
  protected create(): void {
    const [name, from] = [this.name(), this.from()];
    if (!name || this.problem() || !from) return;
    this.job.set(this.ops.start(this.view.ws, this.view.repo, { op: 'createBranch', name, from }, 'top') ?? this.job());
  }
}
