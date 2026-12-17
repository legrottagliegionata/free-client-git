import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { NgTemplateOutlet } from '@angular/common';
import { afterNextRender, Component, computed, effect, ElementRef, inject, Injector, signal, untracked } from '@angular/core';
import type { Commit, Replaced } from '../../../../shared/api';
import { Api } from '../core/api';
import { Clock } from '../core/clock';
import { Ops, type OpRun } from '../core/ops';
import { plural } from '../core/repos';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { PhaseGuard } from '../ui/phase-guard';
import { exactDate, shortDate } from './dates';
import { JobOutput } from './job-output';
import { refName } from './labels';
import { busyReason } from './op-words';
import { personOf } from './people';
import { ownersOf } from './push-state';
import type { RepoView } from './repo-view';

export const FORCE_DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '640px', maxWidth: '94vw', ariaLabelledBy: 'force-title', autoFocus: 'first-heading' } as const;

/**
 * Push forzato: che cosa sparisce dal remoto e che cosa ne prende il posto. Si invia solo ciò che qui si è letto: se il branch o il
 * remoto cambiano, il server si ferma e si ricomincia da una lettura nuova.
 */
@Component({
  selector: 'app-force-push',
  imports: [Badge, Busy, Empty, Hint, Icon, JobOutput, NgTemplateOutlet],
  template: `
    <header class="dialog-head">
      <span class="sign"><app-icon name="up" /></span>
      <div class="grow"><h1 id="force-title">Push forzato{{ plan() ? ' su ' + plan()!.destination : '' }}</h1><p role="status">{{ summary() }}</p></div>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="close()"><app-icon name="x" /></button>
    </header>
    <div class="content">
      @if (job(); as run) { <app-job-output [run]="run" [plain]="true" /> }
      @if (problem(); as text) {
        <app-empty class="compact" icon="warn" heading="Non si riesce a leggere che cosa c’è sul remoto" role="alert"><p>{{ text }}</p><button type="button" class="button" (click)="read()"><app-icon name="reload" />Riprova</button></app-empty>
      } @else if (plan(); as it) {
        @if (it.total.replaced === 0) {
          <app-empty class="compact" icon="check" heading="Non c’è nulla da sostituire"><p>Il remoto non ha commit che qui mancano: basta un push normale.</p></app-empty>
        } @else if (it.total.unsent === 0) {
          <app-empty class="compact" icon="down" heading="Non c’è nulla di nuovo da inviare"><p>{{ it.destination }} è stato riscritto e il tuo branch è rimasto indietro: tutto ciò che c’è qui il remoto lo ha già avuto.</p></app-empty>
        } @else {
          @if (it.total.others && !job()) {
            <div class="others"><app-icon name="warn" /><div>
              <p class="strong">{{ which(it) }} lavoro di {{ owners(true) }}, e il tuo branch non {{ it.total.others === 1 ? 'lo ha' : 'li ha' }}.</p>
              <p>Con il push forzato {{ it.total.others === 1 ? 'sparisce' : 'spariscono' }} dal remoto, anche per chi ci sta lavorando. Di solito conviene {{ it.total.others === 1 ? 'riportarlo' : 'riportarli' }} qui prima.</p>
              <p>{{ it.you ? 'Qui il tuo indirizzo è ' + it.you + '.' : 'Qui git non ha un tuo indirizzo: non si può sapere quali commit sono tuoi.' }}</p>
              <label><input class="check" type="checkbox" [checked]="sure()" (change)="sure.set(!sure())">Ho controllato: il lavoro di {{ owners() }} si può togliere dal remoto</label>
            </div></div>
          }
          <section><h2>Spariscono dal remoto<app-badge tone="bad">{{ it.total.replaced }}</app-badge><span class="note">{{ whose(it) }}</span></h2>
            <ng-container [ngTemplateOutlet]="commits" [ngTemplateOutletContext]="{ $implicit: rows(it.commits), more: it.total.replaced - it.commits.length, gone: true }" /></section>
          <section><h2>Prendono il loro posto<app-badge tone="up">{{ it.total.added }}</app-badge></h2>
            @if (it.added.length) { <ng-container [ngTemplateOutlet]="commits" [ngTemplateOutletContext]="{ $implicit: rows(it.added), more: it.total.added - it.added.length }" /> }
            @else { <p class="nothing">Nessuno: il branch torna a un commit più vecchio.</p> }</section>
        }
      } @else if (!failed()) { <div class="waiting" aria-hidden="true"><span class="bone"></span><span class="bone"></span><span class="bone"></span></div> }
    </div>
    <footer class="dialog-foot">
      <button type="button" class="button" (click)="close()">{{ job() ? 'Chiudi' : 'Annulla' }}</button>
      @if (failed()) { <button type="button" class="button" (click)="again()"><app-icon name="sync" />Fetch e ricontrolla</button> }
      <p class="muted grow">{{ running() ? 'Puoi chiudere: continua da solo.' : waiting() }}</p>
      @if (plan() && plan()!.total.replaced && plan()!.total.unsent && !failed()) {
        <button type="button" class="button primary" [appBusy]="running()" [disabled]="waiting() !== '' || (plan()!.total.others > 0 && !sure())" (click)="confirm()"><app-icon name="up" />Sostituisci {{ commitsOf(plan()!.total.replaced) }} su {{ plan()!.destination }}</button>
      }
    </footer>

    <ng-template #commits let-rows let-more="more" let-gone="gone">
      <ul [class.gone]="gone">
        @for (row of rows; track row.sha) {
          <li><span class="mark face" aria-hidden="true" [attr.data-color]="row.person.color">{{ row.person.initials }}</span><span class="subject">{{ row.subject }}</span><span class="who" [class.other]="row.lost !== undefined" [appHint]="row.lost ? row.lost.name + '\n' + row.lost.email : ''">{{ row.lost?.name ?? row.author }}</span><span class="when" [appHint]="row.exact">{{ row.when }}</span><span class="mono">{{ row.sha.slice(0, 8) }}</span></li>
        }
        @if (more > 0) { <li class="more">e altri {{ more }}</li> }
      </ul>
    </ng-template>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    .sign { display: grid; flex: none; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--bad-bg); color: var(--bad); }
    .sign app-icon { width: 18px; height: 18px; }
    h1:focus { outline: none; }
    .content { display: grid; flex: 1; align-content: start; gap: 16px; min-height: 190px; overflow-y: auto; padding: 14px 20px 18px; background: var(--panel2); }
    h2 { display: flex; align-items: center; gap: 8px; min-height: 22px; margin-bottom: 6px; }
    .note { color: var(--muted); font-size: 12px; font-weight: 400; }
    ul { border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    li { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 5px 12px; }
    li + li { border-top: 1px solid var(--line2); }
    .face { width: 20px; height: 20px; border-radius: 50%; font-size: 8.5px; }
    .subject { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .gone .subject { text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--bad) 60%, transparent); }
    .who, .when, li .mono { flex: none; color: var(--muted); font-size: 12px; }
    .who { max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .who.other { color: var(--bad); font-weight: 620; }
    .more { color: var(--muted); font-size: 12px; }
    .nothing { color: var(--muted); }
    .others { display: flex; gap: 10px; padding: 12px 14px; border-radius: 9px; background: var(--bad-bg); box-shadow: 0 0 0 1px color-mix(in srgb, var(--bad) 35%, transparent); }
    .others > app-icon { margin-top: 1px; color: var(--bad); }
    .others > div { display: grid; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
    .strong { color: var(--bad); font-weight: 620; }
    .others label { display: flex; align-items: flex-start; gap: 8px; padding-top: 4px; font-weight: 600; cursor: pointer; }
    .others input { flex: none; margin-top: 2px; }
    .waiting { display: grid; gap: 14px; padding: 12px 0; }
    .dialog-foot p { padding-left: 4px; font-size: 12px; }
  `,
})
export class ForcePushDialog {
  protected readonly dialog = inject(DialogRef);
  private readonly data = inject<{ view: RepoView; branch: string }>(DIALOG_DATA);
  private readonly view = this.data.view;
  private readonly api = inject(Api);
  private readonly ops = inject(Ops);
  private readonly clock = inject(Clock);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  /** Il branch di cui si è chiesto: se intanto quello attivo cambia, questa finestra parla ancora del primo. */
  private readonly ref = `refs/heads/${this.data.branch}`;

  protected readonly plan = signal<Replaced | null>(null);
  protected readonly problem = signal<string | null>(null);
  protected readonly job = signal<OpRun | null>(null);
  protected readonly sure = signal(false);
  protected readonly running = computed(() => this.job()?.busy() ?? false);
  /** Perché la conferma deve aspettare: nel repository c'è un'altra operazione. */
  protected readonly waiting = computed(() => { const run = this.ops.current(this.view.ws, this.view.repo); return run !== this.job() ? busyReason(run) : ''; });
  protected readonly failed = computed(() => { const run = this.job(); return run !== null && !run.busy() && !run.outcome()?.ok; });
  protected owners(addresses = false): string { const plan = this.plan(); return plan ? ownersOf(plan, addresses) : ''; }
  protected which({ total }: Replaced): string {
    if (total.others === total.replaced) return total.others === 1 ? 'Questo commit è' : 'Questi commit sono';
    return total.others === 1 ? 'Uno di questi commit è' : `${total.others} di questi commit sono`;
  }
  /** Di chi sono. "Tuo" solo se l'indirizzo dell'autore è quello dell'utente. */
  protected whose({ total, integrated }: Replaced): string {
    const { replaced, others, own } = total;
    const same = replaced - others - own;
    if (!others && integrated) return 'la versione precedente degli stessi commit';
    if (own === replaced) return `${own === 1 ? 'tuo, ma mai passato' : 'tuoi, ma mai passati'} da questo branch: forse da un altro computer`;
    if (others === replaced) return '';
    return [others && `${others} di altri`, own && `${own} ${own === 1 ? 'tuo' : 'tuoi'}`, same && `${same} di altri con lo stesso cambiamento qui`].filter(Boolean).join(', ');
  }
  protected readonly summary = computed(() => {
    if (this.running()) return this.job()!.kind === 'fetch' ? 'Fetch in corso' : 'In corso';
    if (this.failed()) return 'Non è andata come previsto: leggi perché, e ricontrolla prima di riprovare';
    if (this.problem()) return '';
    return this.plan() ? `Riscrive sul remoto la storia di ${refName(this.ref)}: non è ancora partito nulla` : 'Leggo che cosa c’è sul remoto…';
  });
  protected readonly commitsOf = (count: number) => plural(count, 'commit', 'commit');
  private turn = 0;
  private readonly guard = new PhaseGuard(() => [this.plan(), this.problem(), this.job(), this.running()]);

  constructor() {
    void this.read();
    effect(() => {
      const run = this.job();
      if (!run || run.busy()) return;
      untracked(() => {
        // Di un fetch conta solo ciò che si legge dopo; se non riesce lo dice il suo esito.
        if (run.kind === 'fetch' && run.outcome()?.ok) { this.ops.dismiss(run); this.job.set(null); void this.read(); } else if (run.outcome()?.ok) this.dialog.close(); else this.focusTitle();
      });
    });
  }

  protected rows(commits: readonly Replaced['commits'][number][]) { return commits.map((c) => ({ ...c, person: personOf(c.author), when: shortDate(c.date, this.clock.now()), exact: exactDate(c.date) })); }

  protected async read(): Promise<void> {
    const turn = ++this.turn;
    this.plan.set(null);
    this.problem.set(null);
    this.sure.set(false);
    this.focusTitle();
    try {
      const plan = await this.api.replaced(this.view.ws, this.view.repo, this.ref);
      if (turn === this.turn) this.plan.set(plan);
    } catch (error) { if (turn === this.turn) this.problem.set(error instanceof Error ? error.message : String(error)); }
  }

  protected confirm(): void {
    const plan = this.plan();
    if (!plan || !plan.total.unsent || this.job() || !this.guard.ready() || (plan.total.others > 0 && !this.sure())) return;
    const { sha, remoteSha, destination } = plan;
    this.job.set(this.ops.start(this.view.ws, this.view.repo, { op: 'forcePush', ref: this.ref, sha, remoteSha, destination }, 'top'));
    this.focusTitle();
  }

  /** Ciò che si era letto non vale più: si ricomincia da un fetch. */
  protected again(): void {
    this.plan.set(null);
    this.job.set(this.ops.start(this.view.ws, this.view.repo, { op: 'fetch' }, 'top'));
  }

  protected close(): void {
    const run = this.job();
    // L'esito lo si è letto qui: sotto il titolo della tab non si ripete.
    if (run && !run.busy()) this.ops.dismiss(run);
    this.dialog.close();
  }

  /** Il pulsante con il fuoco sparisce quando cambia la fase: mai su uno che agisce. */
  private focusTitle(): void {
    afterNextRender({ write: () => {
      const title = this.host.nativeElement.querySelector('h1');
      if (!title || (this.host.nativeElement.contains(document.activeElement) && document.activeElement !== title)) return;
      title.tabIndex = -1;
      title.focus();
    } }, { injector: this.injector });
  }
}
