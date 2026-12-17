import { Dialog, DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { NgTemplateOutlet } from '@angular/common';
import { afterNextRender, Component, computed, DestroyRef, ElementRef, inject, Injector, Service, signal } from '@angular/core';
import type { GroupAction, GroupResult, GroupRow, GroupTarget, RepoId } from '../../../../shared/api';
import { Api, ApiError } from '../core/api';
import { shortRef } from '../core/branch-state';
import { Clock, lasting } from '../core/clock';
import { plural, titlesOf } from '../core/repos';
import { Runs, targetKey, type FoundJob, type GroupRun } from '../core/runs';
import { Store } from '../core/store';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { remoteWords } from './remote-words';

interface Words {
  name: string; icon: IconName; ready: string; none: string; direction: string;
  confirm(branches: string, repositories: string): string;
}
const WORDS: Record<GroupAction, Words> = {
  fetch: { name: 'Fetch', icon: 'sync', ready: '', none: 'Nessun repository da aggiornare', direction: '', confirm: () => '' },
  pull: { name: 'Pull', icon: 'down', ready: 'Da aggiornare', none: 'Niente da ricevere', direction: 'Da', confirm: (branches, repositories) => `Aggiorna ${branches} in ${repositories}` },
  push: { name: 'Push', icon: 'up', ready: 'Da inviare', none: 'Niente da inviare', direction: 'Verso', confirm: (branches, repositories) => `Invia ${branches} in ${repositories}` },
};
const KINDS: Record<string, string> = {
  'group-fetch': 'Fetch', 'group-pull': 'Pull', 'group-push': 'Push', fetch: 'Fetch', pull: 'Pull', push: 'Push', forcePush: 'Push forzato',
  commit: 'Commit', stage: 'Stage', unstage: 'Stage', hunk: 'Stage', createBranch: 'Nuovo branch', switch: 'Cambio di branch', mergetool: 'Strumento di merge',
};
/** Nome di un lavoro trovato sul server: "Fetch di 12 repository". */
export const jobName = ({ info }: FoundJob): string => `${KINDS[info.kind] ?? 'Operazione'} di ${plural(info.repos.length, 'repository', 'repository')}`;
const actionOf = ({ info }: FoundJob): GroupAction => (/pull/i.test(info.kind) ? 'pull' : /push/i.test(info.kind) ? 'push' : 'fetch');
/** Nome e avanzamento di un'azione: "Push: 1 di 2", poi l'esito. */
export function runName(run: GroupRun): string {
  const { failed, silent } = run.outcomes();
  const name = WORDS[run.action].name;
  if (run.refused()) return `${name}: non è partito`;
  if (!run.ended()) return `${name}: ${run.results().size} di ${run.rows.length}`;
  return failed || silent ? `${name}: ${failed + silent} da controllare` : `${name} finito`;
}

const DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '860px', maxWidth: '94vw', ariaLabelledBy: 'group-title', autoFocus: 'first-heading' } as const;

type Request = { ws: string; action: GroupAction; targets: GroupTarget[]; scope: string } | { run: GroupRun } | { job: FoundJob };

/** Apre la finestra delle azioni di gruppo. Senza bersagli l'azione vale per tutto il workspace. */
@Service()
export class GroupDialog {
  private readonly dialog = inject(Dialog);
  private readonly store = inject(Store);

  open(action: GroupAction, targets: GroupTarget[], scope = 'tutto il workspace'): void {
    const ws = this.store.active()?.id;
    if (ws !== undefined) this.show({ ws, action, targets, scope });
  }
  reopen(run: GroupRun): void { this.show({ run }); }
  openJob(job: FoundJob): void { this.show({ job }); }

  private show(data: Request): void { this.dialog.open(GroupPanel, { ...DIALOG, data }); }
}

interface Section { key: 'ready' | 'warned' | 'idle' | 'skipped'; title: string; note: string; rows: GroupRow[] }

/**
 * Anteprima, conferma ed esiti di un'azione di gruppo. Si esegue solo ciò che qui si è visto ed è selezionato.
 * L'operazione vive in Runs: chiudere la finestra non la ferma.
 */
@Component({
  selector: 'app-group-panel',
  imports: [Badge, Busy, Empty, Hint, Icon, NgTemplateOutlet],
  template: `
    <header class="dialog-head">
      <span class="sign"><app-icon [name]="words().icon" /></span>
      <div class="grow"><h1 id="group-title">{{ title() }}</h1><p role="status">{{ summary() }}</p></div>
      <button type="button" class="button bare" aria-label="Chiudi la finestra" appHint="Chiudi" (click)="dialog.close()"><app-icon name="x" /></button>
    </header>
    @if (run(); as current) {
      <div class="progress" role="progressbar" aria-label="Avanzamento" aria-valuemin="0" [attr.aria-valuemax]="current.rows.length" [attr.aria-valuenow]="current.results().size"><span [style.width.%]="share()" [class.bad]="current.ended() && current.unsuccessful().length"></span></div>
    }
    @if (why(); as text) { <p class="strip" role="alert"><app-icon name="warn" /><span>{{ text }}</span></p> }

    <div class="content">
      @if (job(); as found) {
        <app-empty [icon]="jobEnded() ? 'check' : 'wait'" [heading]="jobEnded() ? 'Operazione finita' : 'In corso da ' + since()">
          <p>È partita da un’altra finestra o prima di ricaricare questa: qui non arrivano gli esiti, ma lo stato dei repository si aggiorna da solo.</p>
          <p class="names">{{ jobRepos() }}</p>
        </app-empty>
      } @else if (run(); as current) {
        <ul>
          @for (row of current.rows; track key(row)) {
            @let result = current.results().get(key(row));
            <li class="result" [class.flat]="row.target.ref === null" [class.bad]="failed(result)" [attr.data-row]="key(row)">
              <app-icon class="sort" [name]="!result ? 'wait' : result.ok ? 'check' : result.code === 'cancelled' ? 'x' : 'warn'" [class.ok]="result?.ok" [class.bad]="failed(result)" />
              <ng-container [ngTemplateOutlet]="who" [ngTemplateOutletContext]="{ $implicit: row, brief: true }" />
              @let said = result ? remoteWords(result) : '';
              @if (said) { <p class="said"><app-icon name="cloud" /><span class="unseen">Il remoto risponde: </span><span>{{ said }}</span></p> }
              <p class="outcome" [class.muted]="said">@if (result) { {{ result.message }} } @else if (current.ended()) { {{ current.lost() ? 'Esito non arrivato' : 'Nessun esito: controlla il repository' }} } @else { <span class="muted">In attesa dell’esito{{ row.destination ? ', ' + words().direction.toLowerCase() + ' ' + row.destination : '' }}</span> }</p>
              @if (result?.output; as output) { <details [open]="failed(result) && !said && current.outcomes().failed === 1"><summary>Output di git</summary><pre tabindex="0">{{ output }}</pre></details> }
            </li>
          }
        </ul>
        @if (current.skipped.length) { <ng-container [ngTemplateOutlet]="part" [ngTemplateOutletContext]="{ $implicit: skippedSection(current.skipped) }" /> }
      } @else if (problem(); as text) {
        <app-empty icon="warn" heading="L’anteprima non si riesce a preparare"><p>{{ text }}</p><button type="button" class="button" (click)="again()"><app-icon name="reload" />Riprova</button></app-empty>
      } @else if (rows() === null) {
        <div class="waiting" aria-hidden="true">@for (width of bones; track $index) { <div><span class="bone"></span><span class="bone" [style.width.%]="width"></span><span class="bone"></span></div> }</div>
      } @else {
        @if (nothing()) { <app-empty class="compact" [icon]="words().icon" [heading]="words().none"><p>{{ rows()!.length ? 'Nessuna riga si può selezionare: sotto c’è il perché.' : 'Non ci sono branch con commit da inviare.' }}</p></app-empty> }
        @for (section of sections(); track section.key) { <ng-container [ngTemplateOutlet]="part" [ngTemplateOutletContext]="{ $implicit: section }" /> }
      }
    </div>

    <footer class="dialog-foot">
      <p class="muted grow">{{ footnote() }}</p>
      @if (run(); as current) {
        @if (!current.ended()) {
          <button type="button" class="button" [appBusy]="current.cancelling()" (click)="runs.cancel(current)"><app-icon name="x" />Annulla</button>
        } @else if (retriable().length) {
          <button type="button" class="button" (click)="retry(current)"><app-icon name="reload" />Riprova {{ retriable().length === 1 ? 'quello non riuscito' : 'i ' + retriable().length + ' non riusciti' }}</button>
        }
        <button type="button" class="button" [class.primary]="current.ended()" (click)="dialog.close()">Chiudi</button>
      } @else if (job(); as found) {
        @if (!jobEnded()) { <button type="button" class="button" [appBusy]="stopping()" (click)="stopJob(found)"><app-icon name="x" />Annulla</button> }
        <button type="button" class="button" (click)="dialog.close()">Chiudi</button>
      } @else {
        <button type="button" class="button" (click)="dialog.close()">Chiudi</button>
        @if (rows()?.length && !nothing()) { <button type="button" class="button primary" [disabled]="!selected().length" (click)="confirm()"><app-icon [name]="words().icon" />{{ confirmText() }}</button> }
      }
    </footer>

    <ng-template #part let-section>
      <section [class]="section.key">
        @if (section.key === 'idle') {
          <h2><button type="button" class="fold" [attr.aria-expanded]="idle()" (click)="idle.set(!idle())"><app-icon [name]="idle() ? 'expand' : 'right'" />{{ section.title }} <app-badge>{{ section.rows.length }}</app-badge></button></h2>
        } @else {
          <h2>@if (section.key === 'ready') { <input type="checkbox" [checked]="whole(section)" [indeterminate]="partial(section)" [attr.aria-label]="'Seleziona tutti: ' + section.title" (change)="toggleAll(section)"> }
            {{ section.title }} <app-badge>{{ section.rows.length }}</app-badge></h2>
        }
        @if (section.key !== 'idle' || idle()) {
          @if (section.note) { <p class="about">{{ section.note }}</p> }
          <ul>
            @for (row of section.rows; track key(row)) {
              <li [attr.data-row]="key(row)" [class.pickable]="!row.skip">
                @if (!row.skip) { <label class="pick"><input type="checkbox" [checked]="chosen().has(key(row))" [attr.aria-label]="labelOf(row)" [attr.aria-describedby]="row.warning ? 'warning-' + key(row) : null" (change)="toggle(row)"></label> }
                @else { <app-icon class="sort" name="hide" /> }
                <ng-container [ngTemplateOutlet]="who" [ngTemplateOutletContext]="{ $implicit: row, brief: false }" />
                <span class="commits">{{ row.commits ? commits(row.commits) : '' }}</span>
                @if (row.warning) { <p class="warning" [id]="'warning-' + key(row)"><app-icon name="warn" /><span>{{ row.warning }}</span></p> }
                @if (row.skip) { <p class="reason">{{ row.skip }}</p> }
              </li>
            }
          </ul>
        }
      </section>
    </ng-template>

    <ng-template #who let-row let-brief="brief">
      @let name = nameOf(row.target.repo);
      <span class="what"><span class="name">{{ name.name }}</span> @if (name.place) { <span class="place">{{ name.place }}</span> }</span>
      @if (row.target.ref !== null) {
        <span class="route">
          <span class="mono">{{ short(row.target.ref) }}</span>
          @if (row.destination && !brief) { <span class="to"><app-icon class="small" [name]="action() === 'pull' ? 'left' : 'right'" /><span class="unseen">{{ words().direction }}</span><span class="mono">{{ row.destination }}</span></span> }
        </span>
      }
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
    .content > app-empty p { max-width: 460px; }
    .names { margin-top: 6px; color: var(--text); }
    app-empty .button { margin-top: 10px; }
    section + section, ul + section, app-empty + section { margin-top: 18px; }
    h2 { display: flex; align-items: center; gap: 8px; min-height: 24px; margin-bottom: 6px; padding-left: 13px; }
    .warned h2, .skipped h2 { padding-left: 2px; }
    .idle h2 { padding: 0; }
    .fold { display: flex; align-items: center; gap: 8px; height: 26px; padding: 0 6px 0 0; border: 0; border-radius: var(--radius-small); background: none; font-weight: 640; }
    .fold app-icon { color: var(--faint); }
    .about { margin: -2px 0 8px 2px; color: var(--muted); font-size: 12px; }
    ul { border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    li { display: grid; grid-template-columns: 15px minmax(130px, 210px) 1fr auto; column-gap: 12px; align-items: center; min-height: 38px; padding: 7px 14px 7px 13px; }
    li + li { border-top: 1px solid var(--line2); }
    .sort { color: var(--faint); }
    .sort.ok { color: var(--up); }
    .sort.bad { color: var(--bad); }
    .pick { display: grid; place-items: center; align-self: stretch; margin: -7px -12px -7px -13px; padding: 0 12px 0 13px; cursor: pointer; }
    .what, .route, .route .mono { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .name { font-weight: 600; }
    .place { margin-left: .35em; color: var(--faint); }
    /* Branch e destinazione, uno sotto l'altro, non si tagliano mai: se sono lunghi vanno a capo. */
    .route { display: grid; gap: 1px; }
    .route .mono { overflow: visible; overflow-wrap: anywhere; white-space: normal; }
    .to { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .to app-icon { margin-right: -2px; color: var(--faint); }
    .to .mono { color: var(--accent); }
    .commits { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .warning, .reason, .said, .outcome, details { grid-column: 2 / -1; }
    .said { display: flex; gap: 7px; padding-top: 4px; color: var(--bad); font-weight: 600; overflow-wrap: anywhere; white-space: pre-line; }
    .said app-icon { margin-top: 2px; }
    .warning { display: flex; align-items: baseline; gap: 6px; padding-top: 3px; color: var(--mod); }
    .warning app-icon { width: 13px; height: 13px; transform: translateY(2px); }
    .reason, .outcome { padding-top: 2px; color: var(--muted); overflow-wrap: anywhere; }
    .skipped .name { font-weight: 500; }
    .result.bad .outcome:not(.muted) { color: var(--bad); }
    .flat .outcome { grid-column: 3 / -1; padding: 0; }
    .flat details { grid-column: 3 / -1; }
    details { min-width: 0; margin-top: 4px; font-size: 12px; }
    summary { width: max-content; border-radius: 4px; color: var(--accent); cursor: pointer; }
    pre { max-height: 190px; margin: 6px 0 4px; overflow: auto; padding: 9px 11px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel2); color: var(--text); font: 12px/18px var(--mono); overflow-wrap: anywhere; white-space: pre-wrap; }
    .waiting { display: grid; gap: 1px; border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    .waiting div { display: grid; grid-template-columns: 170px 1fr 60px; gap: 20px; align-items: center; height: 38px; padding: 0 14px; }
    .dialog-foot { min-height: 57px; }
    .dialog-foot p { font-size: 12px; }
  `,
})
export class GroupPanel {
  protected readonly dialog = inject(DialogRef);
  protected readonly runs = inject(Runs);
  private readonly api = inject(Api);
  private readonly store = inject(Store);
  private readonly clock = inject(Clock);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly request = inject<Request>(DIALOG_DATA);
  private readonly ws = 'run' in this.request ? this.request.run.ws : 'job' in this.request ? this.request.job.ws : this.request.ws;
  private readonly scope = 'run' in this.request ? this.request.run.scope : 'scope' in this.request ? this.request.scope : '';
  protected readonly job = signal('job' in this.request ? this.request.job : null);
  protected readonly action = signal<GroupAction>('run' in this.request ? this.request.run.action : 'action' in this.request ? this.request.action : actionOf(this.request.job));
  protected readonly bones = [40, 55, 35, 48, 42];

  protected readonly run = signal<GroupRun | null>(null);
  protected readonly rows = signal<GroupRow[] | null>(null);
  protected readonly chosen = signal<ReadonlySet<string>>(new Set());
  /** L'anteprima non si legge. */
  protected readonly problem = signal<string | null>(null);
  /** Perché l'anteprima si è riaperta. */
  protected readonly why = signal<string | null>(null);
  protected readonly idle = signal(false);
  protected readonly stopping = signal(false);
  private targets: GroupTarget[] = 'targets' in this.request ? this.request.targets : [];
  private reading: AbortController | null = null;
  private gone = false;

  protected readonly key = (row: GroupRow) => targetKey(row.target);
  protected readonly short = shortRef;
  protected readonly remoteWords = remoteWords;
  protected readonly commits = (count: number) => plural(count, 'commit', 'commit');
  protected readonly failed = (result: GroupResult | undefined) => result !== undefined && !result.ok && result.code !== 'cancelled';
  protected readonly words = computed(() => WORDS[this.action()]);
  private readonly titles = computed(() => titlesOf(this.store.reposOf(this.ws)));
  protected nameOf(id: RepoId): { name: string; place: string } { return this.titles().get(id) ?? { name: 'Repository non più presente', place: '' }; }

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
  protected readonly nothing = computed(() => this.rows()?.every((r) => r.skip !== null) ?? false);
  protected readonly selected = computed(() => (this.rows() ?? []).filter((r) => r.skip === null && this.chosen().has(this.key(r))));
  protected readonly confirmText = computed(() => {
    const rows = this.selected();
    if (!rows.length) return 'Nessun branch selezionato';
    const main = new Map(this.store.reposOf(this.ws).map((r) => [r.id, r.main ?? r.id]));
    const repos = new Set(rows.map((r) => main.get(r.target.repo) ?? r.target.repo)).size;
    return this.words().confirm(plural(rows.length, 'branch', 'branch'), plural(repos, 'repository', 'repository'));
  });

  protected readonly title = computed(() => { const job = this.job(); return job ? jobName(job) : `${this.words().name} · ${this.scope}`; });
  protected readonly summary = computed(() => {
    const run = this.run();
    if (this.job()) return this.jobEnded() ? 'Finita' : 'In corso';
    if (run) {
      const { ok, failed, cancelled, silent } = run.outcomes();
      const parts = [
        ok ? plural(ok, 'riuscito', 'riusciti') : '', failed ? `${failed} non ${failed === 1 ? 'riuscito' : 'riusciti'}` : '', cancelled ? plural(cancelled, 'annullato', 'annullati') : '', silent ? `${silent} senza esito` : '',
      ].filter(Boolean).join(', ');
      if (run.ended()) return parts;
      return `${run.cancelling() ? 'Annullamento' : 'In corso'}: ${run.results().size} di ${run.rows.length}${failed ? `, ${failed} non ${failed === 1 ? 'riuscito' : 'riusciti'}` : ''}`;
    }
    if (this.problem()) return '';
    return this.rows() === null ? 'Preparo l’anteprima…' : 'Controlla che cosa succederà: non è ancora partito nulla';
  });
  protected readonly footnote = computed(() => {
    const run = this.run();
    if (run) {
      if (run.lost()) return 'La connessione si è interrotta: l’operazione può essere ancora in corso, controlla la barra in basso.';
      return run.ended() ? '' : 'Puoi chiudere: continua da sola e la ritrovi nella barra in basso.';
    }
    const warned = this.selected().filter((r) => r.warning !== null).length;
    return warned ? `Compresi ${warned} con un avviso`.replace('Compresi 1 ', 'Compreso 1 ') : '';
  });
  protected readonly share = computed(() => { const run = this.run(); return run ? (run.results().size / run.rows.length) * 100 : 0; });

  protected readonly jobEnded = computed(() => { const job = this.job(); return job !== null && !this.runs.others().some((other) => other.info.id === job.info.id); });
  protected readonly since = computed(() => lasting(this.job()?.info.started ?? 0, this.clock.now()));
  protected readonly jobRepos = computed(() => this.job()?.info.repos.map((id) => this.nameOf(id).name).join(', ') ?? '');
  /** Chi non è riuscito, compresi quelli annullati o senza esito. */
  protected readonly retriable = computed(() => this.run()?.unsuccessful() ?? []);

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.gone = true;
      this.reading?.abort();
      this.show(null);
    });
    if ('run' in this.request) {
      const { run } = this.request;
      if (run.refused()) { this.runs.forget(run); void this.reopen(run); } else this.show(run);
    } else if (!this.job()) {
      if (this.action() === 'fetch') this.start(...this.fetchRows());
      else void this.read();
    }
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

  private async reopen(run: GroupRun): Promise<void> {
    this.why.set(`Non è partito nulla. ${run.refused()!.message}. Questa è l’anteprima aggiornata.`.replace('..', '.'));
    if (!this.targets.length && run.rows.length) this.targets = run.rows.map(({ target }) => ({ repo: target.repo, ref: target.ref, sha: null }));
    if (run.action === 'fetch') { this.problem.set(run.refused()!.message); return; }
    await this.again();
  }

  protected labelOf(row: GroupRow): string {
    const { name, place } = this.nameOf(row.target.repo);
    return `${name}${place ? ` in ${place}` : ''}, ${shortRef(row.target.ref ?? '')}, ${this.words().direction.toLowerCase()} ${row.destination ?? ''}, ${this.commits(row.commits)}`;
  }
  protected toggle(row: GroupRow): void { this.pick([row], !this.chosen().has(this.key(row))); }
  protected whole(section: Section): boolean { return section.rows.every((r) => this.chosen().has(this.key(r))); }
  protected partial(section: Section): boolean { return !this.whole(section) && section.rows.some((r) => this.chosen().has(this.key(r))); }
  protected toggleAll(section: Section): void { this.pick(section.rows, !this.whole(section)); }
  private pick(rows: readonly GroupRow[], add: boolean): void {
    const next = new Set(this.chosen());
    for (const row of rows) if (add) next.add(this.key(row)); else next.delete(this.key(row));
    this.chosen.set(next);
  }

  // --- Esecuzione

  protected confirm(): void {
    const rows = this.selected();
    if (rows.length && !this.run()) this.start(rows, []);
  }

  private start(rows: readonly GroupRow[], skipped: readonly GroupRow[]): void {
    this.why.set(null);
    if (!rows.length) { this.rows.set([...skipped]); return; }
    const run = this.runs.start(this.ws, this.action(), rows, this.scope, skipped);
    this.show(run);
    this.focusTitle();
    void run.finished.then(() => {
      if (this.gone || this.run() !== run) return;
      if (run.refused()) {
        this.show(null);
        void this.reopen(run);
        return;
      }
      // Il pulsante Annulla è appena sparito; e il primo errore può essere fuori vista.
      this.focusTitle();
      afterNextRender({ write: () => this.host.nativeElement.querySelector('.result.bad')?.scrollIntoView?.({ block: 'nearest' }) }, { injector: this.injector });
    });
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

  /** Solo quelli non riusciti, e con un'anteprima nuova: ciò che si era visto può non valere più. */
  protected retry(run: GroupRun): void {
    this.targets = this.retriable().map(({ target }) => ({ repo: target.repo, ref: target.ref, sha: null }));
    this.show(null);
    if (run.action === 'fetch') this.start(...this.fetchRows());
    else void this.again();
  }

  protected async stopJob(job: FoundJob): Promise<void> {
    this.stopping.set(true);
    await this.runs.cancelJob(job.info.id);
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
