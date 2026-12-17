import { afterRenderEffect, Component, computed, DestroyRef, ElementRef, inject, viewChild } from '@angular/core';
import type { GroupAction, GroupTarget, RepoId, RepoInfo, RepoStatus } from '../../../../shared/api';
import { pullsAlone, pushOf } from '../core/branch-state';
import { ago, Clock } from '../core/clock';
import { plural, titlesOf } from '../core/repos';
import { Store } from '../core/store';
import type { OverviewView } from '../core/ui-state';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { SearchField } from '../ui/search-field';
import { Segments, type Segment } from '../ui/segments';
import { GroupDialog } from './group-dialog';
import { OverviewMemory } from './memory';
import { RepoTable } from './repo-table';
import { TicketList } from './ticket-list';
import { branchIndex, matches, ticketCards } from './tickets-view';

const VIEWS: readonly Segment[] = [{ key: 'repos', label: 'Repository', icon: 'repo' }, { key: 'tickets', label: 'Ticket', icon: 'tag' }];
/** Quanti repository nominare prima di dire solo quanti altri sono. */
const NAMED = 4;
const NAMES: Record<GroupAction, { label: string; icon: IconName }> = {
  fetch: { label: 'Fetch', icon: 'sync' }, pull: { label: 'Pull', icon: 'down' }, push: { label: 'Push', icon: 'up' },
};

interface Reach {
  count: number;
  /** Ciò che il pulsante aggiunge al numero, senza la vocale finale: " mostrat". */
  suffix: string;
  nouns: [string, string];
  /** Nome dell'unico elemento. */
  name: string | null;
  targets: Record<GroupAction, GroupTarget[]>;
  pulls: number | null; pushes: number | null;
}

/** Panoramica del workspace: lo stato di tutti i repository, per repository o per ticket, e le azioni su molti insieme. */
@Component({
  selector: 'app-overview',
  imports: [Empty, Hint, Icon, RepoTable, SearchField, Segments, TicketList],
  template: `
    <h1 class="unseen">Panoramica di {{ store.active()?.name }}</h1>
    <div class="bar">
      <app-segments label="Vista" [options]="views" [value]="store.overview()" (valueChange)="show($event)" />
      <app-search-field class="filter" [label]="byTicket() ? 'Filtra i ticket per codice, repository o branch' : 'Filtra i repository per nome o branch'" [placeholder]="byTicket() ? 'Filtra ticket o branch' : 'Filtra repository o branch'"
        [value]="store.find()" (valueChange)="store.setFind($event)" />
      <span class="grow"></span>
      @if (chosen().size) {
        <p class="chosen"><span role="status">{{ chosenText() }}</span><button type="button" class="button bare small" aria-label="Deseleziona tutti" appHint="Deseleziona tutti" (click)="select(none)"><app-icon class="small" name="x" /></button></p>
      } @else if (!reach() && fetched(); as text) { <p class="fetched" [appHint]="text.about"><span>{{ text.shown }}</span><span class="unseen">{{ text.about }}</span></p> }
      @for (action of actions(); track action.key) {
        <button type="button" class="button" [class.primary]="action.key === 'push'" [attr.data-action]="action.key" [disabled]="action.disabled" [attr.aria-label]="action.about" [appHint]="action.about" (click)="run(action.key)">
          <app-icon [name]="action.icon" />{{ action.label }}
          @if (action.key !== 'fetch') { <span class="number" [class.unknown]="action.count === null">{{ action.count }}</span> }
        </button>
      }
    </div>
    <div class="scroll" #scroll (scroll)="keepScroll(scroll)">
      @if (!store.loaded() && !byTicket()) {
        <p class="unseen" role="status">Lettura dei repository…</p>
        <div class="waiting" aria-hidden="true"><div class="card">@for (width of bones; track $index) { <div class="bones"><span class="bone"></span><span class="bone" [style.width.%]="width"></span></div> }</div></div>
      } @else if (store.loaded() && !store.repos().length) {
        <app-empty class="raised" icon="folder" heading="Nessun repository"><p>Le cartelle di questo workspace non ne contengono. Controllale nelle impostazioni.</p></app-empty>
      } @else if (byTicket()) {
        @if (cards(); as all) {
          @if (shown().length) { <app-ticket-list [cards]="shown()" [ws]="ws()" /> }
          @else if (all.length) { <app-empty class="raised" icon="search" heading="Nessun ticket corrisponde"><p>Cambia il filtro o svuotalo.</p></app-empty> }
          @else { <app-empty class="raised" icon="tag" heading="Nessun branch di lavoro"><p>Qui compaiono i branch locali di tutti i repository, raggruppati per codice del ticket.</p></app-empty> }
        } @else if (store.ticketsError(); as why) {
          <app-empty class="raised" icon="warn" heading="I ticket non si riescono a leggere"><p>{{ why }}</p><button type="button" class="button" (click)="store.loadTickets()"><app-icon name="reload" />Riprova</button></app-empty>
        } @else {
          <div class="waiting">
            @for (lines of skeleton; track $index) {
              <div class="card" aria-hidden="true">
                <div class="bones first"><span class="bone"></span><span class="bone"></span></div>
                @for (width of lines; track $index) { <div class="bones"><span class="bone"></span><span class="bone" [style.width.%]="width"></span><span class="bone pill"></span><span class="bone"></span></div> }
              </div>
            }
            <p class="muted" role="status">{{ store.loaded() ? 'Confronto i branch di ' + units() + ' con il loro branch di integrazione. La prima volta può richiedere qualche secondo.' : 'Lettura dei repository…' }}</p>
          </div>
        }
      } @else if (found().length) {
        <app-repo-table [repos]="found()" [selected]="chosen()" [branches]="index()" (selectedChange)="select($event)" />
      } @else {
        <app-empty class="raised" icon="search" heading="Nessun repository corrisponde"><p>Cambia il filtro o svuotalo.</p></app-empty>
      }
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; container: overview / inline-size; }
    .bar { display: flex; flex: none; align-items: center; gap: 8px; padding: 16px 18px 12px; }
    .bar > :not(.filter, .chosen, .grow) { flex: none; }
    .filter { flex: 0 1 230px; min-width: 120px; }
    .fetched, .chosen { color: var(--muted); font-size: 12px; white-space: nowrap; }
    .chosen { display: flex; flex: 0 1 auto; align-items: center; gap: 4px; min-width: 0; height: 32px; padding: 0 5px 0 10px; border-radius: var(--radius); background: var(--accent-bg); color: var(--accent); font-weight: 600; }
    .chosen .button { color: var(--accent); }
    .chosen span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .number { min-width: 18px; text-align: center; }
    .number.unknown { height: 16px; opacity: .5; }
    .scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 1px 18px 18px; }
    .scroll > app-empty { min-height: 70%; }
    app-empty p { max-width: 400px; }
    app-empty .button { margin-top: 10px; }
    .waiting { display: flex; flex-direction: column; gap: 12px; }
    .waiting > p { text-align: center; }
    .bones { display: grid; grid-template-columns: 190px 1fr 110px 90px; gap: 34px; align-items: center; height: 36px; padding: 0 16px; }
    .bones + .bones { border-top: 1px solid var(--line2); }
    .bones .bone { width: 80%; }
    .bones.first { height: 46px; }
    .bones.first .bone { width: 70%; height: 12px; }
    .bones.first .bone:last-child { width: 150px; }
    .bones .pill { width: 100%; height: 18px; border-radius: 9px; }
    @container overview (width < 900px) {
      .bar { flex-wrap: wrap; }
      .filter { flex: 1; }
      .bar > .grow { flex: 0 0 100%; height: 0; margin-top: -8px; }
      .fetched, .chosen { margin-right: auto; }
      .bones { grid-template-columns: 130px 1fr 90px 70px; gap: 18px; }
    }
  `,
})
export class Overview {
  protected readonly store = inject(Store);
  private readonly memory = inject(OverviewMemory);
  private readonly groups = inject(GroupDialog);
  private readonly clock = inject(Clock);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroll');
  protected readonly views = VIEWS;
  protected readonly none: ReadonlySet<RepoId> = new Set();
  protected readonly bones = [35, 60, 40, 55, 30, 45, 65, 38, 50, 42];
  protected readonly skeleton = [[45, 45, 45], [52, 52], [38, 38], [48]];

  protected readonly ws = computed(() => this.store.active()?.id ?? '');
  protected readonly byTicket = computed(() => this.store.overview() === 'tickets');
  protected readonly units = computed(() => plural(this.store.repos().filter((r) => r.main === null).length, 'repository', 'repository'));
  protected readonly index = computed(() => { const tickets = this.store.tickets(); return tickets && branchIndex(tickets, { repos: this.store.repos(), status: this.store.status() }); });

  protected readonly cards = computed(() => {
    const tickets = this.store.tickets();
    return tickets && ticketCards(tickets, { repos: this.store.repos(), status: this.store.status(), done: this.store.active()?.done ?? {} });
  });
  protected readonly shown = computed(() => (this.cards() ?? []).filter((card) => matches(card.text, this.store.find())));
  protected readonly found = computed(() => this.store.repos().filter((r) => matches(`${r.folder} ${r.name} ${this.store.status().get(r.id)?.branch ?? ''}`.toLowerCase(), this.store.find())));

  /** Repository scelti nella tabella. Nell'altra vista non si vedono, quindi non contano. */
  protected readonly chosen = computed(() => {
    const selection = this.memory.selection().get(this.ws());
    if (this.byTicket() || !selection?.size) return this.none;
    return new Set(this.store.repos().map((r) => r.id).filter((id) => selection.has(id)));
  });
  protected readonly chosenText = computed(() => {
    const count = this.chosen().size;
    const hidden = count - this.found().filter((r) => this.chosen().has(r.id)).length;
    return plural(count, 'selezionato', 'selezionati') + (hidden ? `, ${plural(hidden, 'nascosto dal filtro', 'nascosti dal filtro')}` : '');
  });

  /** I numeri prima di ↑ e ↓ valgono all'ultimo fetch: si dice quello più vecchio, perché è il repository meno aggiornato a ingannare. */
  protected readonly fetched = computed(() => {
    const all = [...this.store.status().values()].filter((s) => s.error === undefined && s.hasRemote);
    if (!all.length) return null;
    const titles = titlesOf(this.store.repos());
    // Il fetch è del repository intero: i worktree riportano la stessa data.
    const namesWhere = (test: (s: RepoStatus) => boolean) => {
      const names = this.store.repos().filter((r) => r.main === null && all.some((s) => s.id === r.id && test(s))).map((r) => { const { name, place } = titles.get(r.id)!; return place ? `${name} (${place})` : name; });
      return { count: names.length, list: names.slice(0, NAMED).join(', ') + (names.length > NAMED ? ` e altri ${names.length - NAMED}` : '') };
    };
    const never = namesWhere((s) => s.lastFetch === null);
    if (never.count) return all.every((s) => s.lastFetch === null) ? { shown: 'Nessun fetch finora', about: 'Vale per tutti i repository' } : { shown: `Fetch mai fatto in ${plural(never.count, 'repository', 'repository')}`, about: `Mai fatto in ${never.list}` };
    const when = (s: RepoStatus) => ago(s.lastFetch!, this.clock.now());
    const dates = all.toSorted((a, b) => a.lastFetch! - b.lastFetch!);
    const [oldest, newest] = [when(dates[0]!), when(dates.at(-1)!)];
    if (oldest === newest) return { shown: `Ultimo fetch ${oldest}`, about: 'Vale per tutti i repository' };
    return { shown: `Fetch più vecchio ${oldest}`, about: `Il più vecchio è di ${namesWhere((s) => when(s) === oldest).list}` };
  });

  /**
   * Su che cosa agiscono i pulsanti: i repository scelti, altrimenti ciò che il filtro lascia vedere, altrimenti tutto (null).
   * Mai più di ciò che si vede: un filtro nasconde righe, e chi preme Push si aspetta che valga per le altre.
   */
  protected readonly reach = computed<Reach | null>(() => {
    const chosen = this.chosen();
    if (chosen.size) return this.reachOf(this.store.repos().filter((r) => chosen.has(r.id)), '', ['repository selezionato', 'repository selezionati']);
    if (this.store.find().trim() === '') return null;
    if (!this.byTicket()) return this.reachOf(this.found(), ' mostrat', ['repository mostrato', 'repository mostrati']);
    const cards = this.shown();
    const all = (action: GroupAction) => cards.flatMap((card) => card[action]);
    return {
      count: cards.length, suffix: ' mostrat', nouns: ['ticket mostrato', 'ticket mostrati'], name: cards.length === 1 ? cards[0]!.name : null,
      targets: { fetch: [...new Map(all('fetch').map((t) => [t.repo, t])).values()], pull: all('pull'), push: all('push') },
      pulls: !this.cards() || cards.some((c) => c.pulls === null) ? null : cards.reduce((sum, c) => sum + c.pulls!, 0),
      pushes: this.cards() && cards.reduce((sum, c) => sum + c.pushes, 0),
    };
  });
  private reachOf(repos: readonly RepoInfo[], suffix: string, nouns: [string, string]): Reach {
    const targets = repos.map((r): GroupTarget => ({ repo: r.id, ref: null, sha: null }));
    return {
      count: repos.length, suffix, nouns, name: repos.length === 1 ? repos[0]!.name : null, targets: { fetch: targets, pull: targets, push: targets },
      pulls: this.pullsIn(repos), pushes: this.pushesIn(repos),
    };
  }

  // Quanti branch l'anteprima selezionerebbe da sola: null finché non si può dire.
  private pullsIn(repos: readonly RepoInfo[]): number | null {
    const status = this.store.status();
    if (!this.store.loaded() || repos.some((r) => !status.has(r.id))) return null;
    return repos.filter((r) => pullsAlone(status.get(r.id)!)).length;
  }
  /** Da una riga si invia il branch corrente, da tutto il workspace ogni branch. */
  private pushesIn(repos: readonly RepoInfo[] | null): number | null {
    const [status, index] = [this.store.status(), this.index()];
    if (!index || (repos ?? this.store.repos()).some((r) => !status.has(r.id))) return null;
    const current = repos && new Set(repos.map((r) => `${r.main ?? r.id}:refs/heads/${status.get(r.id)!.branch}`));
    return [...index].filter(([key, branch]) => (!current || current.has(key)) && pushOf(branch, status.get(key.slice(0, key.indexOf(':')))?.integration ?? null) === 'ready').length;
  }
  protected readonly actions = computed(() => {
    const reach = this.reach();
    const one = reach?.count === 1;
    const short = !reach ? '' : one ? ` di 1${reach.suffix && `${reach.suffix}o`}` : ` dei ${reach.count}${reach.suffix && `${reach.suffix}i`}`;
    const where = !reach ? 'di tutto il workspace' : one ? `del ${reach.nouns[0]}` : `dei ${reach.count} ${reach.nouns[1]}`;
    const counts = { fetch: null, pull: reach ? reach.pulls : this.pullsIn(this.store.repos()), push: reach ? reach.pushes : this.pushesIn(null) };
    return (['fetch', 'pull', 'push'] as const).map((key) => {
      const { label, icon } = NAMES[key];
      const count = counts[key];
      return {
        key, icon, label: label + short, count, about: `${label} ${where}${count === null ? '' : `: ${plural(count, 'branch', 'branch')}`}`,
        // Un elenco vuoto varrebbe per tutto il workspace.
        disabled: !this.store.loaded() || !this.store.repos().length || reach?.targets[key].length === 0,
      };
    });
  });

  constructor() {
    inject(DestroyRef).onDestroy(this.store.followTickets());
    // Tornando qui, o a un altro workspace, si ritrova il punto in cui si era.
    afterRenderEffect({ write: () => { this.scroller().nativeElement.scrollTop = this.memory.scroll.get(this.place()) ?? 0; } });
  }
  private readonly place = computed(() => `${this.ws()} ${this.store.overview()} ${this.store.loaded()}`);
  protected keepScroll(scroller: HTMLElement): void { this.memory.scroll.set(this.place(), scroller.scrollTop); }

  protected show(view: string): void { this.store.setView(view as OverviewView); }
  protected select(repos: ReadonlySet<RepoId>): void { this.memory.select(this.ws(), repos); }

  protected run(action: GroupAction): void {
    const reach = this.reach();
    if (reach && !reach.targets[action].length) return;
    this.groups.open(action, reach?.targets[action] ?? [], !reach ? 'tutto il workspace' : reach.name ?? `${reach.count} ${reach.nouns[1]}`, () => document.querySelector(`[data-action=${action}]:enabled`));
  }
}
