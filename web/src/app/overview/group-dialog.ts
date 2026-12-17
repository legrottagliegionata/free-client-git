import { Dialog, DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { NgTemplateOutlet } from '@angular/common';
import { afterNextRender, Component, computed, DestroyRef, effect, ElementRef, inject, Injector, Service, signal, untracked } from '@angular/core';
import type { GroupAction, GroupRow, GroupTarget } from '../../../../shared/api';
import { Api } from '../core/api';
import { shortRef } from '../core/branch-state';
import { plural, titleOf } from '../core/repos';
import { Runs, targetKey, type FoundJob, type GroupRun } from '../core/runs';
import { Store } from '../core/store';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { PhaseGuard } from '../ui/phase-guard';
import { FoundJobPanel } from './found-job';
import { outcomeText, runTitle, UNKNOWN, WORDS } from './run-names';
import { RunResults } from './run-results';
import { TargetTitle } from './target-title';

const DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '860px', maxWidth: '94vw', ariaLabelledBy: 'group-title', autoFocus: 'first-heading' } as const;

type Request = { ws: string; action: GroupAction; targets: GroupTarget[]; scope: string } | { run: GroupRun } | { job: FoundJob };

/** Apre la finestra delle azioni di gruppo. Senza bersagli l'azione vale per tutto il workspace. */
@Service()
export class GroupDialog {
  private readonly dialog = inject(Dialog);
  private readonly store = inject(Store);

  /** back: dove torna il fuoco se il pulsante premuto non c'è più, per esempio perché il suo branch è stato inviato. */
  open(action: GroupAction, targets: GroupTarget[], scope = 'tutto il workspace', back?: () => HTMLElement | null): void {
    const ws = this.store.active()?.id;
    if (ws !== undefined) this.show({ ws, action, targets, scope }, back);
  }
  reopen(run: GroupRun): void { this.show({ run }); }
  openJob(job: FoundJob): void { this.show({ job }); }

  private show(data: Request, back?: () => HTMLElement | null): void {
    // Un tasto tenuto premuto sul pulsante lo attiva più volte prima che la finestra prenda il fuoco.
    if (this.dialog.openDialogs.length) return;
    this.dialog.open(GroupPanel, { ...DIALOG, data }).closed.subscribe(() => setTimeout(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      (back?.() ?? document.querySelector<HTMLElement>('[data-action=push]:enabled') ?? document.querySelector<HTMLElement>('#tab-panel'))?.focus();
    }));
  }
}

interface Section { key: 'ready' | 'warned' | 'idle' | 'skipped'; title: string; note: string; rows: GroupRow[] }

/**
 * Anteprima, conferma ed esiti di un'azione di gruppo. Si esegue solo ciò che qui si è visto ed è selezionato.
 * L'operazione vive in Runs: chiudere la finestra non la ferma.
 */
@Component({
  selector: 'app-group-panel',
  imports: [Badge, Busy, Empty, FoundJobPanel, Hint, Icon, NgTemplateOutlet, RunResults, TargetTitle],
  template: `
    @if (job(); as found) { <app-found-job [job]="found" (preview)="takeUp($event)" /> } @else {
    <header class="dialog-head">
      <span class="sign"><app-icon [name]="words().icon" /></span>
      <div class="grow"><h1 id="group-title">{{ title() }}</h1><p role="status">{{ summary() }}</p></div>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="dialog.close()"><app-icon name="x" /></button>
    </header>
    @if (run(); as current) {
      <div class="progress" role="progressbar" aria-label="Avanzamento" aria-valuemin="0" [attr.aria-valuemax]="current.rows.length" [attr.aria-valuenow]="current.results().size"><span [style.width.%]="share()" [class.bad]="current.ended() && current.outcomes().failed"></span></div>
    }
    @if (alert(); as text) { <p class="strip" role="alert"><app-icon name="warn" /><span>{{ text }}</span></p> }

    <div class="content">
      @if (run(); as current) {
        <app-run-results [run]="current" />
        @if (current.skipped.length) { <ng-container [ngTemplateOutlet]="part" [ngTemplateOutletContext]="{ $implicit: skippedSection(current.skipped) }" /> }
      } @else if (problem(); as text) {
        <app-empty icon="warn" heading="L’anteprima non si riesce a preparare"><p>{{ text }}</p><button type="button" class="button" (click)="again()"><app-icon name="reload" />Riprova</button></app-empty>
      } @else if (rows() === null) {
        <div class="waiting" aria-hidden="true">@for (width of bones; track $index) { <div><span class="bone"></span><span class="bone" [style.width.%]="width"></span><span class="bone"></span></div> }</div>
      } @else {
        @if (emptyText(); as text) { <app-empty class="compact" [icon]="words().icon" [heading]="words().none"><p>{{ text }}</p></app-empty> }
        @for (section of sections(); track section.key) { <ng-container [ngTemplateOutlet]="part" [ngTemplateOutletContext]="{ $implicit: section }" /> }
      }
    </div>

    <!-- La conferma sta da sola a destra: dove in altre fasi ci sono Annulla, Chiudi o Riprova non c'è mai. -->
    <footer class="dialog-foot">
      <button type="button" class="button" (click)="dialog.close()">Chiudi</button>
      @if (run(); as current) {
        @if (!current.ended()) {
          <button type="button" class="button" [appBusy]="current.cancelling()" (click)="runs.cancel(current)"><app-icon name="x" />Annulla</button>
        } @else if (retryText(); as text) {
          <button type="button" class="button" (click)="retry(current)"><app-icon name="reload" />{{ text }}</button>
        }
      }
      <p class="muted grow">{{ footnote() }}</p>
      @if (!run() && possible()) { <button type="button" class="button primary" [disabled]="!selected().length" (click)="confirm()"><app-icon [name]="words().icon" />{{ confirmText() }}</button> }
    </footer>
    }

    <ng-template #part let-section>
      <section [class]="section.key">
        @if (section.key === 'idle') {
          <h2><button type="button" class="fold" [attr.aria-expanded]="idle()" (click)="idle.set(!idle())"><app-icon [name]="idle() ? 'expand' : 'right'" />{{ section.title }} <app-badge>{{ section.rows.length }}</app-badge>@if (picked(section); as count) { <span class="picked">{{ count }}</span> }</button></h2>
        } @else {
          <h2>@if (section.key === 'ready') { <input type="checkbox" [checked]="whole(section)" [indeterminate]="partial(section)" [attr.aria-label]="'Seleziona tutti: ' + section.title" (change)="pick(section.rows, !whole(section))"> }
            {{ section.title }} <app-badge>{{ section.rows.length }}</app-badge></h2>
        }
        @if (section.key !== 'idle' || idle()) {
          @if (section.note) { <p class="about">{{ section.note }}</p> }
          <ul>
            @for (row of section.rows; track key(row)) {
              <li [attr.data-row]="key(row)">
                @if (!row.skip) { <label class="pick"><input type="checkbox" [checked]="chosen().has(key(row))" [attr.aria-label]="labelOf(row)" [attr.aria-describedby]="row.warning ? 'warning-' + key(row) : null" (change)="pick([row], !chosen().has(key(row)))"></label> }
                @else { <app-icon class="sort" name="hide" /> }
                <app-target-title [ws]="ws" [action]="action()" [row]="row" />
                <span class="commits">{{ row.commits ? commits(row.commits) : '' }}</span>
                @if (row.warning) { <p class="warning" [id]="'warning-' + key(row)"><app-icon name="warn" /><span>{{ row.warning }}</span></p> }
                @if (row.skip) { <p class="reason">{{ row.skip }}</p> }
              </li>
            }
          </ul>
        }
      </section>
    </ng-template>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    .sign { display: grid; flex: none; place-items: center; width: 34px; height: 34px; border-radius: 9px; background: var(--accent-bg); color: var(--accent); }
    .sign app-icon { width: 18px; height: 18px; }
    h1:focus { outline: none; }
    .progress { flex: none; height: 3px; margin-top: -1px; background: var(--neutral); }
    .progress span { display: block; height: 100%; background: var(--accent); }
    .progress .bad { background: var(--bad); }
    .strip { display: flex; flex: none; align-items: center; gap: 10px; padding: 10px 20px; border-bottom: 1px solid color-mix(in srgb, var(--bad) 35%, transparent); background: var(--bad-bg); color: var(--bad); }
    .content { flex: 1; min-height: 168px; overflow-y: auto; padding: 14px 20px 18px; background: var(--panel2); }
    app-empty .button { margin-top: 10px; }
    section + section, app-run-results + section, app-empty + section { margin-top: 18px; }
    h2 { display: flex; align-items: center; gap: 8px; min-height: 24px; margin-bottom: 6px; padding-left: 13px; }
    .warned h2, .skipped h2 { padding-left: 2px; }
    .idle h2 { padding: 0; }
    .fold { display: flex; align-items: center; gap: 8px; height: 26px; padding: 0 6px 0 0; border: 0; border-radius: var(--radius-small); background: none; font-weight: 640; }
    .fold app-icon { color: var(--faint); }
    .picked { color: var(--accent); font-weight: 600; }
    .about { margin: -2px 0 8px 2px; color: var(--muted); font-size: 12px; }
    ul { border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    li { display: grid; grid-template-columns: 15px minmax(130px, 210px) 1fr auto; column-gap: 12px; align-items: center; min-height: 38px; padding: 7px 14px 7px 13px; }
    li + li { border-top: 1px solid var(--line2); }
    .sort { color: var(--faint); }
    .pick { display: grid; place-items: center; align-self: stretch; margin: -7px -12px -7px -13px; padding: 0 12px 0 13px; cursor: pointer; }
    .commits { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .warning, .reason { grid-column: 2 / -1; }
    .warning { display: flex; align-items: baseline; gap: 6px; padding-top: 3px; color: var(--mod); }
    .warning app-icon { width: 13px; height: 13px; transform: translateY(2px); }
    .reason { padding-top: 2px; color: var(--muted); overflow-wrap: anywhere; }
    .waiting { display: grid; gap: 1px; border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    .waiting div { display: grid; grid-template-columns: 170px 1fr 60px; gap: 20px; align-items: center; height: 38px; padding: 0 14px; }
    .dialog-foot { min-height: 57px; }
    .dialog-foot p { padding-left: 4px; font-size: 12px; }
  `,
})
export class GroupPanel {
  protected readonly dialog = inject(DialogRef);
  protected readonly runs = inject(Runs);
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly request = inject<Request>(DIALOG_DATA);
  protected readonly ws = 'run' in this.request ? this.request.run.ws : 'job' in this.request ? this.request.job.ws : this.request.ws;
  private scope = 'scope' in this.request ? this.request.scope : 'run' in this.request ? this.request.run.scope : '';
  protected readonly action = signal<GroupAction>('run' in this.request ? this.request.run.action : 'action' in this.request ? this.request.action : 'fetch');
  protected readonly bones = [40, 55, 35, 48, 42];

  protected readonly job = signal('job' in this.request ? this.request.job : null);
  protected readonly run = signal<GroupRun | null>(null);
  protected readonly rows = signal<GroupRow[] | null>(null);
  protected readonly chosen = signal<ReadonlySet<string>>(new Set());
  /** L'anteprima non si legge. */
  protected readonly problem = signal<string | null>(null);
  /** Perché l'anteprima si è riaperta. */
  private readonly why = signal<string | null>(null);
  protected readonly idle = signal(false);
  private targets: GroupTarget[] = 'targets' in this.request ? this.request.targets : [];
  private reading: AbortController | null = null;
  private gone = false;

  private readonly guard = new PhaseGuard(() => [this.job(), this.run(), this.run()?.ended(), this.rows() === null, this.problem()]);

  protected readonly key = (row: GroupRow) => targetKey(row.target);
  protected readonly commits = (count: number) => plural(count, 'commit', 'commit');
  protected readonly words = computed(() => WORDS[this.action()]);

  protected readonly sections = computed<Section[]>(() => {
    const rows = this.rows() ?? [];
    const open = rows.filter((r) => r.skip === null);
    const sections: Section[] = [
      { key: 'ready', title: this.words().ready, note: '', rows: open.filter((r) => r.selected) },
      { key: 'warned', title: 'Da controllare', note: 'Non sono selezionati: aggiungili a mano se è quello che vuoi.', rows: open.filter((r) => !r.selected && (r.warning !== null || r.commits > 0)) },
      { key: 'idle', title: 'Già aggiornati all’ultimo fetch', note: 'Il pull fa prima il fetch: se li selezioni può trovare commit nuovi.', rows: open.filter((r) => !r.selected && r.warning === null && r.commits === 0) },
      this.skippedSection(rows.filter((r) => r.skip !== null)),
    ];
    return sections.filter((s) => s.rows.length);
  });
  protected skippedSection(rows: readonly GroupRow[]): Section { return { key: 'skipped', title: 'Saltati', note: '', rows: [...rows] }; }
  /** Qualche riga si può selezionare. */
  protected readonly possible = computed(() => this.rows()?.some((r) => r.skip === null) ?? false);
  protected readonly emptyText = computed(() => {
    const keys = this.sections().map((s) => s.key);
    if (keys.includes('ready') || keys.includes('warned')) return '';
    if (keys.includes('idle')) return 'All’ultimo fetch erano già tutti aggiornati.';
    return keys.length ? 'Nessuna riga si può selezionare: sotto c’è il perché.' : this.words().empty;
  });
  protected readonly selected = computed(() => (this.rows() ?? []).filter((r) => r.skip === null && this.chosen().has(this.key(r))));
  protected readonly confirmText = computed(() => {
    const rows = this.selected();
    if (!rows.length) return 'Nessun branch selezionato';
    const main = new Map(this.store.reposOf(this.ws).map((r) => [r.id, r.main ?? r.id]));
    const repos = new Set(rows.map((r) => main.get(r.target.repo) ?? r.target.repo)).size;
    return this.words().confirm(plural(rows.length, 'branch', 'branch'), plural(repos, 'repository', 'repository'));
  });

  protected readonly title = computed(() => { const run = this.run(); return run ? runTitle(run) : `${this.words().name} · ${this.scope}`; });
  protected readonly summary = computed(() => {
    const run = this.run();
    if (run?.ended()) return run.unknown() ? `Finita: ${UNKNOWN}` : outcomeText(run);
    if (run) {
      const { failed } = run.outcomes();
      return `${run.cancelling() ? 'Annullamento' : 'In corso'}: ${run.results().size} di ${run.rows.length}${failed ? `, ${plural(failed, 'non riuscito', 'non riusciti')}` : ''}`;
    }
    if (this.problem()) return '';
    return this.rows() === null ? 'Preparo l’anteprima…' : 'Controlla che cosa succederà: non è ancora partito nulla';
  });
  protected readonly alert = computed(() => { const run = this.run(); return run ? (run.ended() ? null : run.problem()) : this.why(); });
  protected readonly footnote = computed(() => {
    const run = this.run();
    if (run?.unknown()) return run.job() === null ? 'La connessione si è interrotta prima di sapere se è partita.' : 'Il server non ne sa più nulla: riapri l’anteprima per vedere che cosa manca.';
    if (run?.ended()) return '';
    // Il nome della scheda serve solo se la risposta si è interrotta sotto gli occhi dell'utente.
    if (run?.lost() && !('run' in this.request)) return 'La connessione si è interrotta: l’operazione continua, e gli esiti arrivano con qualche secondo di ritardo.';
    if (run) return 'Puoi chiudere: continua da sola e la ritrovi nella barra in basso.';
    const warned = this.selected().filter((r) => r.warning !== null).length;
    return warned ? `${warned === 1 ? 'Compreso' : 'Compresi'} ${warned} con un avviso` : '';
  });
  protected readonly share = computed(() => { const run = this.run(); return run ? (run.results().size / run.rows.length) * 100 : 0; });

  /** Che cosa si può rifare: chi non è riuscito, compresi gli annullati, e chi è rimasto senza esito, che non è un fallimento. */
  protected readonly retryText = computed(() => {
    const run = this.run();
    const all = run?.unsuccessful().length ?? 0;
    if (!run || !all) return '';
    const { silent, cancelled } = run.outcomes();
    const open = run.action === 'fetch' ? 'Ripeti il fetch' : 'Riapri l’anteprima';
    if (run.unknown()) return open;
    if (silent === all) return `${open} ${all === 1 ? 'di quello' : `dei ${all}`} senza esito`;
    if (cancelled === all) return `Riprova ${all === 1 ? 'quello annullato' : `i ${all} annullati`}`;
    const which = silent ? 'non riusciti o senza esito' : 'non riusciti';
    return `Riprova ${all === 1 ? 'quello non riuscito' : `i ${all} ${which}`}`;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.gone = true;
      this.reading?.abort();
      this.show(null);
      const job = this.job();
      if (job && this.runs.others().some((other) => other.info.id === job.info.id && other.ended)) this.runs.forgetJob(job.info.id);
    });
    // Anche quando la fine si scopre chiedendola al server, dopo che la risposta si è interrotta.
    effect(() => { const run = this.run(); if (run?.ended()) untracked(() => this.finished(run)); });
    if ('run' in this.request) this.show(this.request.run);
    else if (!this.job()) this.begin();
  }

  private begin(): void {
    if (this.action() === 'fetch') this.start(...this.fetchRows());
    else void this.read();
  }

  /** Da un'operazione di cui non si conosce l'esito all'anteprima per gli stessi repository. */
  protected takeUp({ action, targets }: { action: GroupAction; targets: GroupTarget[] }): void {
    const job = this.job()!;
    this.runs.forgetJob(job.info.id);
    this.scope = plural(targets.length, 'repository', 'repository');
    this.action.set(action);
    this.targets = targets;
    this.job.set(null);
    this.focusTitle();
    this.begin();
  }

  /** Un'azione finita e guardata non resta nella barra di stato. */
  private show(run: GroupRun | null): void {
    const old = this.run();
    old?.shown.set(false);
    if (old?.ended()) this.runs.forget(old);
    run?.shown.set(true);
    this.run.set(run);
  }

  // --- Anteprima

  private async read(): Promise<void> {
    this.reading?.abort();
    const { signal } = this.reading = new AbortController();
    this.rows.set(null);
    this.problem.set(null);
    try {
      const rows = await this.api.groupPreview(this.ws, this.action(), this.targets, signal);
      if (signal.aborted) return;
      this.rows.set(rows);
      this.chosen.set(new Set(rows.filter((r) => r.selected && r.skip === null).map(this.key)));
    } catch (error) {
      if (!signal.aborted) this.problem.set(error instanceof Error ? error.message : String(error));
    }
  }

  /** Anteprima da capo: l'elenco dei repository può essere cambiato, e uno solo che manca la farebbe rifiutare tutta. */
  protected async again(): Promise<void> {
    this.rows.set(null);
    this.problem.set(null);
    this.focusTitle();
    try { await this.store.reloadRepos(this.ws); } catch { /* lo dirà l'anteprima */ }
    if (this.gone) return;
    const present = new Set(this.store.reposOf(this.ws).map((r) => r.id));
    const targets = this.targets.filter((t) => present.has(t.repo));
    // Un elenco vuoto varrebbe per tutto il workspace.
    if (this.targets.length && !targets.length) { this.rows.set([]); return; }
    this.targets = targets;
    await this.read();
  }

  protected labelOf(row: GroupRow): string {
    const { name, place } = titleOf(this.store.reposOf(this.ws), row.target.repo);
    return `${name}${place ? ` in ${place}` : ''}, ${shortRef(row.target.ref ?? '')}, ${this.words().direction.toLowerCase()} ${row.destination ?? ''}, ${this.commits(row.commits)}`;
  }
  private ticked(section: Section): number { return section.rows.filter((r) => this.chosen().has(this.key(r))).length; }
  protected whole(section: Section): boolean { return this.ticked(section) === section.rows.length; }
  protected partial(section: Section): boolean { return this.ticked(section) > 0 && !this.whole(section); }
  protected picked(section: Section): string { const count = this.ticked(section); return count ? plural(count, 'selezionato', 'selezionati') : ''; }
  protected pick(rows: readonly GroupRow[], add: boolean): void {
    const next = new Set(this.chosen());
    for (const row of rows) if (add) next.add(this.key(row)); else next.delete(this.key(row));
    this.chosen.set(next);
  }

  // --- Esecuzione

  protected confirm(): void {
    const rows = this.selected();
    // Il controllo sul tempo c'è già sui clic; qui vale per qualunque strada porti alla conferma.
    if (rows.length && !this.run() && this.guard.ready()) this.start(rows, []);
  }

  private start(rows: readonly GroupRow[], skipped: readonly GroupRow[]): void {
    this.why.set(null);
    if (!rows.length) { this.rows.set([...skipped]); return; }
    this.show(this.runs.start(this.ws, this.action(), rows, this.scope, skipped));
    this.focusTitle();
  }

  private finished(run: GroupRun): void {
    const refused = run.refused();
    if (refused) {
      this.show(null);
      this.why.set(`Non è partito nulla. ${refused.message}. Questa è l’anteprima aggiornata.`.replace('..', '.'));
      if (!this.targets.length) this.targets = run.rows.map(({ target }) => ({ repo: target.repo, ref: target.ref, sha: null }));
      if (run.action === 'fetch') this.problem.set(refused.message); else void this.again();
      return;
    }
    // Il pulsante Annulla è appena sparito; e il primo errore può essere fuori vista.
    this.focusTitle();
    afterNextRender({ write: () => this.host.nativeElement.querySelector('.result.bad')?.scrollIntoView?.({ block: 'nearest' }) }, { injector: this.injector });
  }

  /** Un fetch non cambia nulla del lavoro: parte subito, una volta per repository, perché i worktree condividono i riferimenti. */
  private fetchRows(): [GroupRow[], GroupRow[]] {
    const repos = this.store.reposOf(this.ws);
    const asked = this.targets.length ? this.targets.map((t) => t.repo) : repos.map((r) => r.id);
    const ids = new Set(asked.map((id) => repos.find((r) => r.id === id)?.main ?? id));
    const rows = [...ids].map((repo): GroupRow => {
      const local = this.store.status().get(repo)?.hasRemote === false && this.store.status().get(repo)?.error === undefined;
      return { target: { repo, ref: null, sha: null }, commits: 0, selected: !local, skip: local ? 'Il repository non ha un remoto' : null, warning: null, destination: null };
    });
    return [rows.filter((r) => r.skip === null), rows.filter((r) => r.skip !== null)];
  }

  /** Con un'anteprima nuova: ciò che si era visto può non valere più. */
  protected retry(run: GroupRun): void {
    this.targets = run.unsuccessful().map(({ target }) => ({ repo: target.repo, ref: target.ref, sha: null }));
    this.scope = runTitle(run).replace(/^\S+ · /, '');
    this.show(null);
    if (run.action === 'fetch') this.start(...this.fetchRows());
    else void this.again();
  }

  /** Il pulsante con il fuoco sparisce quando cambia la fase: il fuoco va al titolo, mai su un pulsante che agisce. */
  private focusTitle(): void {
    afterNextRender({ write: () => {
      const title = this.host.nativeElement.querySelector('h1');
      if (!title || this.host.nativeElement.contains(document.activeElement)) return;
      title.tabIndex = -1; // la finestra lo toglie quando il titolo perde il fuoco la prima volta
      title.focus();
    } }, { injector: this.injector });
  }
}
