import { LiveAnnouncer } from '@angular/cdk/a11y';
import { hasModifierKey } from '@angular/cdk/keycodes';
import { Dialog, DialogRef } from '@angular/cdk/dialog';
import { CdkDrag, CdkDragHandle, CdkDropList, moveItemInArray, type CdkDragDrop } from '@angular/cdk/drag-drop';
import { afterNextRender, Component, computed, ElementRef, inject, Injector, signal } from '@angular/core';
import type { FoundRepo, RepoInfo, Workspace } from '../../../../shared/api';
import { Api, ApiError } from '../core/api';
import { placesOf } from '../core/repos';
import { Store } from '../core/store';
import { Badge } from '../ui/badge';
import { Busy } from '../ui/busy';
import { ask } from '../ui/confirm';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { ChooseFolder } from './choose-folder';
import { WorkspaceMark } from './workspace-mark';
import { applyEdit, EditConflict, isAbsolutePath, withoutConflicts, type EditField, type WorkspaceEdit } from '../core/workspace-edit';

/** Come si apre: con modifiche in sospeso Esc e il clic fuori non la chiudono da soli. */
export const SETTINGS_DIALOG = { panelClass: 'dialog', backdropClass: 'shade', width: '820px', maxWidth: '94vw', ariaLabelledBy: 'settings-title', disableClose: true };

const REMOTES = 'refs/remotes/';
const MAX_MINUTES = 1440;
const DEFAULT_MINUTES = 15;

type Problem = 'name' | 'roots' | 'extra' | 'ticketPattern' | 'minutes' | `integration:${string}`;

/**
 * Impostazioni del workspace attivo. Si tiene solo ciò che l'utente ha cambiato e al salvataggio lo si riporta
 * sulla configurazione appena riletta: così i campi non mostrati e le modifiche di un'altra finestra restano.
 */
@Component({
  selector: 'app-workspace-settings',
  imports: [Badge, Busy, CdkDrag, CdkDragHandle, CdkDropList, ChooseFolder, Hint, Icon, WorkspaceMark],
  template: `
    <header class="dialog-head">
      <app-workspace-mark class="large" [workspace]="{ id: base().id, name: value('name') || base().name }" />
      <div>
        <h1 id="settings-title">Impostazioni di {{ base().name }}</h1>
        <p>{{ units().length }} repository</p>
      </div>
    </header>
    <form (submit)="$event.preventDefault(); save()">
      <section class="pair">
        <label>Nome
          <input class="field" name="name" [value]="value('name')" [attr.aria-invalid]="problems().has('name') ? true : null" #name (input)="set('name', name.value)">
          @if (problems().get('name'); as text) { <span class="error">{{ text }}</span> }
        </label>
        @if (count() > 1) {
          <label class="position">Posizione
            <select class="select" name="position" #place (change)="position.set(+place.value)">
              @for (n of places(); track n) { <option [value]="n" [selected]="n === (position() ?? index())">{{ n + 1 }} di {{ count() }}</option> }
            </select>
          </label>
        }
      </section>

      <fieldset>
        <legend>Cartelle in cui cercare i repository</legend>
        <div class="card">
          <ul>
            @for (root of value('roots'); track root) {
              <li><app-icon name="folder" /><span class="path">{{ root }}</span> <button type="button" class="button quiet" [attr.aria-label]="'Togli la cartella ' + root" (click)="removeRoot(root)">Togli</button></li>
            }
          </ul>
          <div class="add">
            <input class="field" name="root" aria-label="Percorso di una cartella da aggiungere" placeholder="Percorso completo di una cartella" autocomplete="off" spellcheck="false"
              #root (keydown.enter)="$event.preventDefault(); addRoot(root)">
            <app-choose-folder (chosen)="root.value = $event; addRoot(root)" (failed)="note('roots', $event)" />
            <button type="button" class="button" (click)="addRoot(root)"><app-icon name="plus" />Aggiungi cartella</button>
          </div>
        </div>
        @if (problems().get('roots'); as text) { <p class="error" role="status">{{ text }}</p> }
      </fieldset>

      <fieldset class="repositories">
        <legend>Repository <app-badge>{{ units().length }}</app-badge></legend>
        <p class="muted">L’ordine vale per la barra laterale e per i ticket: metti prima i repository da cui gli altri dipendono. Il branch di integrazione si scrive solo se quello automatico non va bene.</p>
        @if (units().length) {
          <div class="card">
            <div class="columns" aria-hidden="true"><span class="what">Nome</span><span class="integration">Branch di integrazione</span><span class="tail"></span></div>
            <ul class="repos" cdkDropList (cdkDropListDropped)="drop($event)">
              @for (repo of units(); track repo.id; let first = $first; let last = $last) {
                <li cdkDrag cdkDragLockAxis="y">
                  <span class="handle" cdkDragHandle aria-hidden="true"><app-icon name="grip" /></span>
                  <span class="what" [appHint]="repo.path"><span class="name">{{ repo.name }}</span> <span class="muted">{{ distinct().get(repo.id) }}</span></span>
                  <input class="field integration mono" name="integration" autocomplete="off" spellcheck="false" [value]="integration(repo)" [placeholder]="automatic(repo)"
                    [attr.aria-label]="'Branch di integrazione di ' + repo.name" [attr.aria-description]="repo.path" [attr.aria-invalid]="problem(repo) ? true : null" #ref (input)="setIntegration(repo, ref.value)">
                  <span class="tail">
                    <button type="button" class="button bare small" data-move="up" [attr.aria-label]="'Sposta in su ' + repo.name" appHint="Sposta in su" [attr.aria-disabled]="first ? true : null" (click)="move(repo, -1, $event)"><app-icon name="up" /></button>
                    <button type="button" class="button bare small" data-move="down" [attr.aria-label]="'Sposta in giù ' + repo.name" appHint="Sposta in giù" [attr.aria-disabled]="last ? true : null" (click)="move(repo, 1, $event)"><app-icon name="down" /></button>
                    <button type="button" class="button bare small" [attr.aria-label]="'Escludi ' + repo.name" [attr.aria-description]="repo.path" [appHint]="'Escludi dal workspace\n' + repo.path" (click)="exclude(repo)"><app-icon name="hide" /></button>
                  </span>
                  @if (problem(repo); as text) { <span class="error wide">{{ text }}</span> }
                </li>
              }
            </ul>
          </div>
        }
        <h2>Repository che stanno altrove</h2>
        <div class="card added">
          <ul>
            @for (item of elsewhere(); track item.path) {
              <li><app-icon name="repo" /><span class="path">{{ item.path }}</span> <span class="muted">{{ item.note }}</span> <button type="button" class="button quiet" [attr.aria-label]="'Togli il repository ' + item.path" (click)="removeRepository(item.path)">Togli</button></li>
            }
          </ul>
          <div class="add">
            <input class="field" name="repository" aria-label="Percorso di un repository da aggiungere" placeholder="Percorso completo di un repository" autocomplete="off" spellcheck="false" [attr.aria-invalid]="problems().has('extra') ? true : null"
              #repository (input)="note('extra', null)" (keydown.enter)="$event.preventDefault(); addRepository(repository)">
            <app-choose-folder (chosen)="repository.value = $event; addRepository(repository)" (failed)="note('extra', $event)" />
            <button type="button" class="button" (click)="addRepository(repository)"><app-icon name="plus" />Aggiungi repository</button>
          </div>
        </div>
        @if (problems().get('extra'); as text) { <p class="error" role="status">{{ text }}</p> }
        @if (value('excluded').length) {
          <h2>Esclusi</h2>
          <ul class="card">
            @for (path of value('excluded'); track path) {
              <li><app-icon name="hide" /><span class="path">{{ path }}</span> <button type="button" class="button quiet" [attr.aria-label]="'Riprendi ' + path" (click)="include(path)"><app-icon name="undo" />Riprendi</button></li>
            }
          </ul>
        }
      </fieldset>

      <section class="pair">
        <label>Espressione per riconoscere i ticket nei nomi dei branch
          <input class="field mono" name="ticketPattern" autocomplete="off" spellcheck="false" [value]="value('ticketPattern')"
            [attr.aria-invalid]="problems().has('ticketPattern') ? true : null" #pattern (input)="set('ticketPattern', pattern.value)">
          @if (problems().get('ticketPattern'); as text) { <span class="error">{{ text }}</span> }
        </label>
      </section>

      <div class="fetch card">
        <label class="check"><input type="checkbox" name="autoFetch" [checked]="value('autoFetchMinutes') !== null" #periodic (change)="set('autoFetchMinutes', periodic.checked ? defaultMinutes : null)"> Fetch periodico</label>
        @if (value('autoFetchMinutes') !== null) {
          <label class="check">ogni <input type="number" class="field" name="minutes" min="1" [max]="maxMinutes" [value]="value('autoFetchMinutes')"
            [attr.aria-invalid]="problems().has('minutes') ? true : null" #minutes (input)="set('autoFetchMinutes', minutes.value === '' ? 0 : +minutes.value)"> minuti</label>
        } @else { <span class="muted">Spento: i commit da ricevere si aggiornano solo quando fai fetch.</span> }
        @if (problems().get('minutes'); as text) { <span class="error">{{ text }}</span> }
      </div>
    </form>

    @if (conflict(); as found) {
      <div class="strip" role="alert"><app-icon name="warn" /><span>{{ found.message }}</span>
        <button type="button" class="button" (click)="keepTheirs(found)">Tieni quelle</button>
        <button type="button" class="button" (click)="keepMine(found)">Usa le mie</button></div>
    } @else if (failure(); as text) {
      <div class="strip" role="alert"><app-icon name="warn" /><span>{{ text }}</span></div>
    } @else if (leaving()) {
      <div class="strip" role="alert"><app-icon name="warn" /><span>Ci sono modifiche non salvate.</span>
        <button type="button" class="button" (click)="dialog.close()">Scarta le modifiche</button></div>
    }
    <div class="dialog-foot">
      <button type="button" class="button quiet remove" [appBusy]="removing()" (click)="remove()"><app-icon name="trash" />Elimina workspace</button>
      <button type="button" class="button" (click)="cancel()">Annulla</button>
      <button type="button" class="button primary" [appBusy]="busy()" (click)="save()"><app-icon name="check" />Salva</button>
    </div>
  `,
  styles: `
    :host { display: flex; flex-direction: column; min-height: 0; max-height: 88vh; }
    h2 { margin: 14px 0 6px; color: var(--muted); font-size: 12px; }
    form { display: flex; flex: 1; flex-direction: column; gap: 20px; min-height: 0; overflow-y: auto; padding: 18px 20px 20px; background: var(--panel2); }
    fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
    legend, .pair label { font-weight: 620; }
    legend { display: flex; align-items: center; gap: 7px; margin-bottom: 8px; padding: 0; }
    legend + p { margin: -4px 0 10px; font-size: 12px; }
    .pair { display: flex; gap: 14px; }
    .pair label { display: flex; flex: 1; flex-direction: column; gap: 6px; }
    .pair .position { flex: none; }
    .error { margin-top: 4px; font-weight: 400; }
    li { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; min-height: 42px; padding: 4px 8px 4px 14px; background: var(--panel); }
    li + li, .add { border-top: 1px solid var(--line2); }
    li > app-icon { color: var(--faint); }
    .path { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .add { display: flex; gap: 8px; padding: 9px 10px; background: var(--panel2); }
    .add .field { flex: 1; min-width: 0; }
    .columns { display: flex; gap: 9px; padding: 6px 8px 6px 14px; border-bottom: 1px solid var(--line); background: var(--panel2); color: var(--faint); font-size: 11.5px; font-weight: 620; }
    .columns .what { padding-left: 24px; }
    .integration { flex: none; width: 210px; }
    .repos .field { height: 28px; border-radius: var(--radius-small); }
    .repos .field:not(:hover, :focus-visible, [aria-invalid=true]) { border-color: var(--line); background: var(--panel2); }
    .tail { display: flex; flex: none; justify-content: flex-end; gap: 2px; width: 76px; }
    .handle { display: grid; place-items: center; width: 15px; color: var(--faint); cursor: grab; }
    .what { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .name { margin-right: 4px; font-weight: 600; }
    .wide { flex-basis: 100%; margin: 0; padding: 0 0 5px 24px; }
    .fetch { display: flex; flex: none; align-items: center; gap: 12px; min-height: 48px; padding: 6px 14px; }
    .fetch .error { margin: 0; }
    .check { display: flex; align-items: center; gap: 8px; }
    .check:first-child { font-weight: 620; }
    .check .field { width: 76px; }
    .remove { height: 32px; margin: 0 auto 0 -8px; color: var(--bad); }
    .strip { padding: 9px 20px; border-width: 1px 0 0; font-size: inherit; }
  `,
})
export class WorkspaceSettings {
  protected readonly dialog = inject(DialogRef);
  private readonly dialogs = inject(Dialog);
  private readonly store = inject(Store);
  private readonly api = inject(Api);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Il workspace come l'utente lo ha visto: serve a riconoscere ciò che un'altra finestra ha cambiato. */
  protected readonly base = signal<Workspace>(this.store.active()!);
  private readonly edit = signal<WorkspaceEdit>({});
  protected readonly position = signal<number | null>(null);
  private readonly repos = computed(() => this.store.repos().filter((r) => r.main === null));

  protected readonly count = computed(() => this.store.workspaces().length);
  protected readonly places = computed(() => this.store.workspaces().map((_, n) => n));
  protected readonly index = computed(() => this.store.workspaces().findIndex((w) => w.id === this.base().id));
  protected readonly distinct = computed(() => placesOf(this.repos()));
  /** Percorsi nell'ordine scelto qui; null finché l'utente non sposta nulla. Un repository arrivato dopo va in fondo. */
  private readonly sequence = signal<readonly string[] | null>(null);
  private readonly arranged = computed(() => {
    const sequence = this.sequence();
    if (!sequence) return this.repos();
    const rank = new Map(sequence.map((path, n) => [path, n]));
    return this.repos().toSorted((a, b) => (rank.get(a.path) ?? sequence.length) - (rank.get(b.path) ?? sequence.length));
  });
  protected readonly units = computed(() => this.arranged().filter((r) => !this.value('excluded').includes(r.path)));

  protected readonly problems = signal<ReadonlyMap<Problem, string>>(new Map());
  protected readonly conflict = signal<EditConflict | null>(null);
  protected readonly failure = signal<string | null>(null);
  protected readonly leaving = signal(false);
  protected readonly busy = signal(false);
  protected readonly removing = signal(false);
  protected readonly defaultMinutes = DEFAULT_MINUTES;
  protected readonly maxMinutes = MAX_MINUTES;

  constructor() {
    // Dagli eventi del dialogo, non da quelli di questo elemento: dopo un clic sul testo il fuoco è altrove.
    this.dialog.keydownEvents.subscribe((event) => {
      if (event.key !== 'Escape' || hasModifierKey(event)) return;
      event.preventDefault();
      if (!this.leaving()) this.cancel();
    });
  }

  protected value<F extends Exclude<EditField, 'integration'>>(field: F): Workspace[F] {
    const edit = this.edit();
    return (field in edit ? edit[field] : this.base()[field]) as Workspace[F];
  }

  protected set<F extends EditField>(field: F, value: WorkspaceEdit[F]): void {
    this.leaving.set(false);
    this.edit.update(({ [field]: _, ...others }) => (
      // Tornare al valore di partenza non è una modifica.
      JSON.stringify(value) === JSON.stringify(this.base()[field]) ? others : { ...others, [field]: value }
    ));
  }

  // --- Cartelle

  protected removeRoot(root: string): void { this.set('roots', this.value('roots').filter((r) => r !== root)); }

  protected async addRoot(field: HTMLInputElement): Promise<void> {
    const root = field.value.trim();
    if (!root) return;
    const problem = (text: string | null) => this.note('roots', text);
    if (!isAbsolutePath(root)) { problem('Scrivi il percorso completo della cartella, senza abbreviazioni come ~.'); return; }
    // Una cartella sbagliata darebbe solo un elenco vuoto, senza dire perché.
    try { await this.api.propose(root); } catch (error) { problem(error instanceof Error ? error.message : String(error)); return; }
    problem(null);
    if (!this.value('roots').includes(root)) this.set('roots', [...this.value('roots'), root]);
    field.value = '';
  }

  // --- Repository che non stanno nelle cartelle

  /** Quelli aggiunti uno a uno che non si vedono tra gli altri: ancora da salvare, oppure spariti dal disco. */
  protected readonly elsewhere = computed(() => {
    const shown = new Set([...this.repos().map((r) => r.path), ...this.value('excluded')]);
    return this.value('extra').filter((path) => !shown.has(path)).map((path) => ({ path, note: this.base().extra.includes(path) ? 'adesso non si trova' : 'da salvare' }));
  });
  protected removeRepository(path: string): void { this.set('extra', this.value('extra').filter((p) => p !== path)); }

  protected async addRepository(field: HTMLInputElement): Promise<void> {
    const path = field.value.trim();
    if (!path) return;
    const problem = (text: string | null) => this.note('extra', text);
    if (!isAbsolutePath(path)) { problem('Scrivi il percorso completo della cartella, senza abbreviazioni come ~.'); return; }
    let found: FoundRepo;
    try { found = await this.api.repository(path); } catch (error) { problem(error instanceof Error ? error.message : String(error)); return; }
    // Per id: lo stesso repository si può raggiungere con più percorsi.
    const known = this.store.repos().find((r) => r.id === found.id);
    if (known && !this.value('excluded').includes(known.path)) { problem(`${known.name} è già in questo workspace.`); return; }
    problem(null);
    const excluded = known?.path ?? found.path;
    if (this.value('excluded').includes(excluded)) this.include(excluded);
    else if (!this.value('extra').includes(found.path)) this.set('extra', [...this.value('extra'), found.path]);
    field.value = '';
  }

  // --- Repository

  protected exclude(repo: RepoInfo): void { this.set('excluded', [...this.value('excluded'), repo.path]); }
  protected include(path: string): void { this.set('excluded', this.value('excluded').filter((p) => p !== path)); }

  protected drop(event: CdkDragDrop<unknown>): void { this.arrange(event.previousIndex, event.currentIndex); }

  protected move(repo: RepoInfo, by: 1 | -1, event: Event): void {
    const from = this.units().indexOf(repo);
    const to = from + by;
    if (to < 0 || to >= this.units().length) return;
    this.arrange(from, to);
    void this.announcer.announce(`${repo.name}, posizione ${to + 1} di ${this.units().length}`);
    // Spostare la riga nella pagina fa perdere il fuoco al suo pulsante.
    const button = event.currentTarget as HTMLElement;
    afterNextRender({ write: () => button.focus() }, { injector: this.injector });
  }

  private arrange(from: number, to: number): void {
    const units = [...this.units()];
    moveItemInArray(units, from, to);
    const hidden = this.arranged().filter((r) => !units.includes(r));
    const paths = [...units, ...hidden].map((r) => r.path);
    this.sequence.set(paths);
    // I percorsi non presenti adesso (disco scollegato, repository esclusi) restano in fondo invece di sparire.
    this.set('order', [...paths, ...this.base().order.filter((path) => !paths.includes(path))]);
  }

  protected integration(repo: RepoInfo): string {
    const edited = this.edit().integration ?? {};
    const ref = repo.path in edited ? edited[repo.path] : this.base().integration[repo.path];
    return ref?.startsWith(REMOTES) ? ref.slice(REMOTES.length) : ref ?? '';
  }

  protected setIntegration(repo: RepoInfo, text: string): void {
    this.note(`integration:${repo.path}`, null);
    const { [repo.path]: _, ...others } = this.edit().integration ?? {};
    const name = text.trim();
    const ref = name === '' ? null : name.startsWith(REMOTES) ? name : `${REMOTES}${name}`;
    const changed = ref === (this.base().integration[repo.path] ?? null) ? others : { ...others, [repo.path]: ref };
    this.leaving.set(false);
    this.edit.update(({ integration: __, ...rest }) => (Object.keys(changed).length ? { ...rest, integration: changed } : rest));
  }

  /** Il branch che vale senza scelta manuale; niente se non si sa ancora. */
  protected automatic(repo: RepoInfo): string {
    const ref = this.store.automaticIntegration(repo.id);
    return ref === undefined ? '' : ref === null ? 'nessuno' : ref.slice(REMOTES.length);
  }

  protected problem(repo: RepoInfo): string | undefined { return this.problems().get(`integration:${repo.path}`); }

  // --- Eliminazione

  protected async remove(): Promise<void> {
    if (this.busy() || this.removing()) return;
    const { id, name } = this.base();
    const sure = await ask(this.dialogs, {
      heading: `Eliminare il workspace ${name}?`, action: 'Elimina workspace',
      text: 'I repository non si toccano: cartelle, file e branch restano dove sono. Si perdono le impostazioni di questo workspace, le sue tab aperte e i branch segnati come conclusi.',
    });
    if (!sure) return;
    this.removing.set(true);
    this.failure.set(null);
    try {
      await this.store.updateWorkspaces((fresh) => fresh.filter((w) => w.id !== id));
      this.dialog.close();
    } catch (error) { this.failure.set(error instanceof Error ? error.message : String(error)); } finally { this.removing.set(false); }
  }

  // --- Salvataggio

  protected cancel(): void {
    if (this.leaving() || (!Object.keys(this.edit()).length && this.position() === null)) this.dialog.close();
    else this.leaving.set(true);
  }

  protected async save(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.leaving.set(false);
    this.failure.set(null);
    this.conflict.set(null);
    try {
      this.problems.set(await this.check());
      if (this.problems().size) {
        afterNextRender({ write: () => this.host.nativeElement.querySelector<HTMLElement>('[aria-invalid=true]')?.focus() }, { injector: this.injector });
        return;
      }
      const base = this.base();
      const [edit, position] = [this.tidy(), this.position()];
      if (Object.keys(edit).length || position !== null) {
        await this.store.updateWorkspaces((fresh) => {
          const mine = fresh.find((w) => w.id === base.id);
          if (!mine) throw new Error('Questo workspace non esiste più: è stato tolto da un’altra finestra.');
          const next = applyEdit(mine, base, edit);
          if (position === null) return fresh.map((w) => (w === mine ? next : w));
          return fresh.filter((w) => w !== mine).toSpliced(position, 0, next);
        });
      }
      this.dialog.close();
    } catch (error) {
      if (error instanceof EditConflict) this.conflict.set(error);
      else this.failure.set(error instanceof Error ? error.message : String(error));
    } finally { this.busy.set(false); }
  }

  private tidy(): WorkspaceEdit {
    const edit = this.edit();
    return edit.name === undefined ? edit : { ...edit, name: edit.name.trim() };
  }

  protected keepMine(conflict: EditConflict): Promise<void> {
    this.base.set(conflict.fresh);
    return this.save();
  }

  protected keepTheirs(conflict: EditConflict): void {
    this.base.set(conflict.fresh);
    this.conflict.set(null);
    this.edit.update((edit) => withoutConflicts(edit, conflict));
    if (conflict.fields.includes('order')) this.sequence.set(conflict.fresh.order);
  }

  private async check(): Promise<Map<Problem, string>> {
    const problems = new Map<Problem, string>();
    if (!this.value('name').trim()) problems.set('name', 'Il nome serve a riconoscere il workspace.');
    if (!this.value('roots').length && !this.value('extra').length) problems.set('roots', 'Serve almeno una cartella, o un repository.');
    try { new RegExp(this.value('ticketPattern')); } catch { problems.set('ticketPattern', 'L’espressione non è valida.'); }
    const minutes = this.value('autoFetchMinutes');
    if (minutes !== null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES)) {
      problems.set('minutes', `Scrivi un numero intero di minuti, da 1 a ${MAX_MINUTES}.`);
    }
    // Un branch che non esiste il server lo ignora in silenzio: qui lo si dice.
    await Promise.all(Object.entries(this.edit().integration ?? {}).map(async ([path, ref]) => {
      const repo = this.repos().find((r) => r.path === path);
      if (ref === null || !repo) return;
      try { await this.api.log(this.base().id, repo.id, { ref }); } catch (error) {
        if (!(error instanceof ApiError && error.status === 400)) throw error;
        problems.set(`integration:${path}`, `${repo.name} non ha un branch remoto ${ref.slice(REMOTES.length)}.`);
      }
    }));
    return problems;
  }

  protected note(problem: Problem, text: string | null): void {
    this.problems.update((all) => {
      const next = new Map(all);
      if (text === null) next.delete(problem); else next.set(problem, text);
      return next;
    });
  }
}
