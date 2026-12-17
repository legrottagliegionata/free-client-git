import { Dialog } from '@angular/cdk/dialog';
import { Component, computed, inject, input, output, signal } from '@angular/core';
import type { BranchInfo, Operation, Replaced, RepoStatus } from '../../../../shared/api';
import { integrationName, missingText, shortRef } from '../core/branch-state';
import { Api } from '../core/api';
import { Ops, type OpRun } from '../core/ops';
import { plural } from '../core/repos';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { ask } from '../ui/confirm';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { BranchMenu } from './branch-menu';
import { FORCE_DIALOG, ForcePushDialog } from './force-push-dialog';
import { NEW_BRANCH_DIALOG, NewBranch } from './new-branch';
import { busyReason } from './op-words';
import { pullState, pushState, type PushState } from './push-state';
import type { RepoView } from './repo-view';

let bars = 0;

/** Branch attivo, quello che segue, e ciò che riguarda branch e remoto. Ogni pulsante spento dice perché. */
@Component({
  selector: 'app-repo-actions',
  imports: [Badge, BranchMenu, Busy, Hint, Icon],
  template: `
    @if (status(); as it) { @if (it.error === undefined) {
      <app-branch-menu [view]="view()" [status]="it" [locked]="switching()" />
      @if (it.upstream) { <span class="upstream" [appHint]="'Branch remoto seguito da questo\\n' + it.upstream"><app-icon name="cloud" /><span>{{ it.upstream }}</span></span> } @else if (it.branch) { <app-badge>solo locale</app-badge> }
      @if (missing(); as text) { <app-badge>{{ text }}</app-badge> }
      <span class="grow"></span>
      <button type="button" class="button wide" aria-label="Nuovo branch" [attr.aria-disabled]="creating() ? true : null" [attr.aria-describedby]="id + '-new'" [appHint]="creating() || 'Crea un branch e passaci'" (click)="create()"><app-icon class="word" name="branch" /><app-icon class="sign" name="plus" /><span class="word">Nuovo branch</span></button>
      <button type="button" class="button" [appBusy]="running() === 'fetch'" [attr.aria-disabled]="fetching() ? true : null" [attr.aria-describedby]="id + '-fetch'" [appHint]="fetching() || 'Legge dal remoto, senza cambiare i tuoi branch'" (click)="fetch()"><app-icon name="sync" />Fetch</button>
      <button type="button" class="button" [appBusy]="running() === 'pull'" [attr.aria-disabled]="pulling() ? true : null" [attr.aria-describedby]="id + '-pull'" [appHint]="pulling() || 'Riceve i commit da ' + it.upstream + (pulls()!.renamed ? ', che ha un nome diverso' : '') + '\\nSolo se il branch può avanzare senza merge'" (click)="pull()"><app-icon name="down" />Pull@if (pulls()!.count; as n) { <span class="number">{{ n }}</span> }</button>
      <button type="button" class="button primary" [appBusy]="sending()" [attr.aria-disabled]="pushing() ? true : null" [attr.aria-describedby]="id + '-push'" [appHint]="pushing() || pushHint()" (click)="push()"><app-icon name="up" />{{ pushes()!.label }}@if (pushes()!.count; as n) { <span class="number">{{ n }}</span> }</button>
      <span class="unseen" [id]="id + '-new'">{{ creating() }}</span><span class="unseen" [id]="id + '-fetch'">{{ fetching() }}</span><span class="unseen" [id]="id + '-pull'">{{ pulling() }}</span><span class="unseen" [id]="id + '-push'">{{ pushing() || pushHint() }}</span>
    } @else { <span class="error">{{ it.error }}</span> } } @else { <span class="bone"></span> }
  `,
  styles: `
    :host { display: flex; flex: none; align-items: center; gap: 8px; min-width: 0; height: 51px; padding: 9px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; container-type: inline-size; }
    .upstream { display: flex; flex: 0 4 auto; align-items: center; gap: 6px; min-width: 0; color: var(--muted); font-size: 12px; }
    .upstream > span { overflow: hidden; text-overflow: ellipsis; }
    app-badge { flex: none; }
    .grow { min-width: 4px; }
    .error { overflow: hidden; text-overflow: ellipsis; }
    .sign { display: none; }
    /* Dove manca lo spazio il nome del branch vale più di quello remoto, quasi sempre uguale. */
    @container (max-width: 900px) { .wide { width: 34px; padding: 0; } .word { display: none; } .sign { display: inline-grid; } }
    @container (max-width: 760px) { .upstream > span { display: none; } }
  `,
})
export class RepoActions {
  readonly view = input.required<RepoView>();
  readonly status = input.required<RepoStatus | null>();
  readonly branch = input.required<BranchInfo | undefined>();
  /** Il push non può riuscire perché sul remoto ci sono commit mai passati da qui. */
  readonly explain = output<void>();
  private readonly dialog = inject(Dialog);
  private readonly ops = inject(Ops);
  private readonly api = inject(Api);
  /** Si leggono i commit da confermare. */
  private readonly reading = signal(false);
  protected readonly id = `actions-${++bars}`;

  private readonly run = computed(() => this.ops.current(this.view().ws, this.view().repo));
  protected readonly running = computed(() => this.run()?.kind);
  protected readonly sending = computed(() => ['push', 'forcePush'].includes(this.running() ?? ''));
  private readonly locked = computed(() => busyReason(this.run()));
  private readonly pending = computed(() => { const { pending } = this.status() ?? {}; return pending ? `C’è un ${pending} in sospeso: prima va concluso` : ''; });

  /** Commit del branch che non sono in quello di integrazione. */
  protected readonly missing = computed(() => {
    const { branch, integration } = this.status() ?? {};
    const info = this.branch();
    return !info || !integration || shortRef(integration) === branch ? '' : missingText(info, integration);
  });
  protected readonly pushes = computed(() => { const status = this.status(); return status && pushState(status, this.branch(), this.view().outgoing.value(), (this.view().outgoing.error() ?? this.view().outgoing.stale()) !== null); });
  protected readonly pulls = computed(() => { const status = this.status(); return status && pullState(status, this.branch()); });

  protected readonly switching = computed(() => this.locked() || this.pending());
  protected readonly creating = computed(() => this.locked() || this.pending() || (this.status()?.head === null ? 'Prima serve almeno un commit' : ''));
  protected readonly fetching = computed(() => this.locked() || (this.status()?.hasRemote ? '' : 'Il repository non ha un remoto'));
  protected readonly pulling = computed(() => this.locked() || (this.pulls()?.why ?? ''));
  protected readonly pushing = computed(() => this.locked() || (this.pushes()?.why ?? ''));
  protected readonly pushHint = computed(() => {
    const push = this.pushes();
    const where = push?.destination;
    switch (push?.kind) {
      case 'publish': return push.warning === undefined ? `Invia a ${where}\nNon si riesce a leggere se sul remoto c’è già: prima si chiede` : push.recreates ? `Crea di nuovo ${where}, che è stato eliminato dal remoto` : `Crea ${where} sul remoto e lo segue`;
      case 'force': return this.view().outgoing.value()?.previous ? `${where} ha la versione precedente degli stessi commit\nPrima di sostituirla vedi che cosa cambia` : `${where} ha commit che hai già riscritto o tolto qui\nPrima di sostituirli vedi che cosa cambia`;
      case 'diverged': return `${where} ha commit che il tuo branch non ha`;
      case 'rewritten': return `${where} ha già tutto ciò che c’è qui, con altri commit`;
      default: return `Invia a ${where}${push?.asks && push.warning ? `\n${push.warning}` : ''}`;
    }
  });

  private start(operation: Operation): void { this.ops.start(this.view().ws, this.view().repo, operation, 'top'); }
  protected fetch(): void { if (!this.fetching()) this.start({ op: 'fetch' }); }
  protected pull(): void {
    const { branch, upstream } = this.status() ?? {};
    // Ciò che si vede adesso: se intanto il branch attivo o quello che segue cambiano, il server si ferma.
    if (!this.pulling() && branch && upstream) this.start({ op: 'pull', ref: `refs/heads/${branch}`, destination: upstream });
  }
  protected create(): void { if (!this.creating() && !this.dialog.openDialogs.length) this.dialog.open(NewBranch, { ...NEW_BRANCH_DIALOG, data: this.view() }); }
  force(): void {
    const branch = this.status()?.branch;
    if (branch && !this.dialog.openDialogs.length) this.dialog.open(ForcePushDialog, { ...FORCE_DIALOG, data: { view: this.view(), branch } });
  }

  protected async push(): Promise<void> {
    const [push, status] = [this.pushes(), this.status()];
    if (this.pushing() || this.reading() || !push || !status?.branch || !status.head || this.dialog.openDialogs.length) return;
    if (push.kind === 'force') { this.force(); return; }
    if (push.kind === 'diverged' || push.kind === 'rewritten') { this.explain.emit(); return; }
    // Ciò che si conferma è ciò che si vede adesso: se intanto il branch si muove, il server si ferma.
    const { branch, head } = status;
    const plan = push.asks ? await this.planOf(status) : null;
    if (push.asks && !await this.confirm(push, status, plan)) return;
    const warning = push.asks ? plan?.warning : push.warning;
    this.start({ op: 'push', ref: `refs/heads/${branch}`, sha: head, ...(push.destination ? { destination: push.destination } : {}), ...(warning === undefined ? {} : { warning }) });
  }

  /** Dopo un errore: lo stesso comando, con ciò che c'è adesso. */
  again({ operation }: OpRun): void {
    switch (operation?.op) {
      case 'fetch': this.fetch(); break;
      case 'pull': this.pull(); break;
      case 'push': case 'forcePush': void this.push(); break;
      case 'createBranch': this.create(); break;
      // Dicono solo dove andare, o che cosa aprire.
      case 'switch': if (!this.switching()) this.start(operation); break;
      case 'mergetool': if (!this.locked()) this.start(operation); break;
    }
  }

  /** Un push che non va da sé: dove arriva e perché conta, con le parole del server, e i commit. */
  private async confirm(push: PushState, status: RepoStatus, plan: Replaced | null): Promise<boolean> {
    if (this.dialog.openDialogs.length) return false;
    const destination = push.destination!;
    const [remote, ...rest] = destination.split('/');
    const target = rest.join('/');
    const count = plan?.total.added ?? push.count;
    const commits = plan?.added ?? [];
    const what = count ? plural(count, 'commit', 'commit') : 'il branch';
    const role = status.integration && shortRef(status.integration) === target ? `${integrationName(status.integration)} è il branch di integrazione` : `${target} è un branch protetto`;
    const behind = push.kind === 'push' && plan && this.branch()?.upstream === null ? plan.total.replaced : 0;
    const parts = [
      ...(plan?.warning ? [plan.warning] : []),
      ...(push.shielded ? [`${role}: il push arriva su ${remote} senza altri passaggi, e da lì a tutti`] : []),
      ...(push.recreates ? ['Di solito un branch remoto si elimina quando il suo lavoro è già stato integrato'] : []),
      ...(status.branch === target ? [] : [`Il branch che invii è ${status.branch}`]),
      ...(behind ? [`${destination} ha ${behind} commit che qui ${behind === 1 ? 'manca' : 'mancano'}: finché non ${behind === 1 ? 'lo porti' : 'li porti'} nel tuo branch, il remoto rifiuta il push`] : []),
      ...(plan ? [] : ['L’elenco dei commit non si riesce a leggere, e nemmeno se sul remoto il branch c’è già: controlla nel grafo prima di inviare']),
    ];
    return ask(this.dialog, {
      heading: push.recreates ? `Creare di nuovo ${destination}?` : push.shielded ? `Inviare ${what} direttamente su ${target}?` : `Inviare ${what} su ${destination}?`,
      text: `${parts.join('. ')}.`,
      items: [...commits.map((c) => c.subject), ...(commits.length && count > commits.length ? [`e altri ${count - commits.length}`] : [])],
      action: `Invia ${what} su ${destination}`,
    });
  }

  /** I commit da inviare, di ciò che si sta confermando e non di una lettura precedente; null se non si riescono a leggere. */
  private async planOf({ branch, head }: RepoStatus): Promise<Replaced | null> {
    const known = this.view().outgoing.value();
    if (known?.sha === head) return known;
    this.reading.set(true);
    try {
      const plan = await this.api.replaced(this.view().ws, this.view().repo, `refs/heads/${branch}`);
      return plan.sha === head ? plan : null;
    } catch { return null; } finally { this.reading.set(false); }
  }
}
