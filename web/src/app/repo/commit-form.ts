import { Dialog } from '@angular/cdk/dialog';
import { Component, computed, effect, ElementRef, inject, input, signal, untracked, viewChild } from '@angular/core';
import type { BranchInfo, Operation, RepoStatus } from '../../../../shared/api';
import { Api } from '../core/api';
import { integrationName, shortRef } from '../core/branch-state';
import { Drafts, MAX_DRAFT } from '../core/drafts';
import { Ops } from '../core/ops';
import { plural } from '../core/repos';
import { Busy } from '../ui/busy';
import { ask } from '../ui/confirm';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { QUIET_MS } from '../ui/phase-guard';
import { refName } from './labels';
import { busyReason } from './op-words';
import { isShielded } from './push-state';
import type { RepoView } from './repo-view';

/** Oltre, il titolo si taglia in molti strumenti. È un consiglio, non un limite. */
const TITLE = 72;
let forms = 0;

/** Il messaggio e il commit. Si registra solo ciò che qui si vede: se nel frattempo è cambiato, il server si ferma. */
@Component({
  selector: 'app-commit-form',
  imports: [Busy, Hint, Icon],
  template: `
    <div class="box" [class.locked]="committing()">
      @if (moved()) {
        <p class="note warn" role="alert"><app-icon name="warn" /><span>L’ultimo commit è cambiato mentre lo correggevi. Il testo è ancora qui.<span class="acts"><button type="button" class="link" (click)="follow()">Correggi quello nuovo</button><button type="button" class="link" (click)="toggle(false)">Torna a un commit normale</button></span></span></p>
      }
      @if (drafts.other(view().repo); as other) {
        <p class="note"><app-icon name="edit" /><span>C’è un altro messaggio iniziato: <q>{{ first(other.text) }}</q><span class="acts"><button type="button" class="link" (click)="drafts.takeOther(view().repo)">Passa a quello</button></span></span></p>
      }
      <div class="scroller"><div class="paper">
        <div class="ink" aria-hidden="true"><b>{{ lines().title }}</b>{{ lines().rest }}&#8203;</div>
        <textarea #field [attr.aria-label]="amending() ? 'Messaggio del commit da correggere' : 'Messaggio del commit'" [attr.aria-describedby]="id + '-title'" placeholder="Messaggio del commit" spellcheck="true"
          [value]="text()" [readOnly]="committing()" (input)="write(field.value)" (keydown)="key($event)"></textarea>
      </div></div>
      <div class="foot">
        <label [appHint]="amendWhy()"><input #box class="check" type="checkbox" [checked]="amending() !== null" [disabled]="amendWhy() !== '' || committing() || reading()" (change)="toggle(!amending())">Correggi l’ultimo commit</label>
        <span class="grow"></span>
        <span class="counter" [class.long]="long()" [id]="id + '-title'" [appHint]="long() ? 'Titolo lungo\\nOltre ' + most + ' caratteri molti strumenti lo tagliano' : ''">@if (long()) { <app-icon class="small" name="warn" /><span class="unseen">Titolo lungo:</span> }<span class="unseen">Caratteri della prima riga:</span> {{ length() }} / {{ most }}</span>
      </div>
    </div>
    @if (warning(); as why) { <p class="note warn"><app-icon name="warn" /><span>{{ why }}</span></p> }
    @if (kept(); as why) { <p class="note warn" role="status"><app-icon name="info" /><span>{{ why }}</span></p> }
    @if (away(); as it) { <p class="note warn" role="status"><app-icon name="branch" /><span>{{ it.why }}</span></p> }
    <button type="button" class="button primary" [appBusy]="committing()" [attr.aria-disabled]="why() ? true : null" [attr.aria-describedby]="id + '-why'" [appHint]="why() || 'Registra ciò che è in stage\\n' + keys" (click)="commit()"><app-icon name="check" /><span class="label">{{ label() }}</span></button>
    <span class="unseen" [id]="id + '-why'">{{ why() }}</span>
  `,
  styles: `
    :host { display: flex; flex: 0 1 auto; flex-direction: column; gap: 10px; min-height: 0; }
    :host > * { flex: none; }
    :host > .box { display: flex; flex: 0 1 auto; flex-direction: column; min-height: 110px; border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    .box:has(textarea:focus-visible) { outline: 2px solid var(--accent); outline-offset: 0; }
    .scroller { flex: 0 1 auto; min-height: 48px; max-height: 26vh; overflow: hidden auto; padding: 10px 12px 0; scrollbar-gutter: auto; }
    .paper { position: relative; min-height: 74px; }
    /* Il testo si disegna sotto il campo, che è trasparente: così il titolo si distingue dal resto senza spostare una lettera. */
    .ink, textarea { width: 100%; margin: 0; padding: 0; border: 0; font: 13px/19px var(--font); letter-spacing: normal; overflow-wrap: break-word; white-space: pre-wrap; word-break: normal; tab-size: 4; }
    .ink { color: var(--muted); }
    .ink b { color: var(--text); font-weight: 400; -webkit-text-stroke: .45px currentColor; }
    textarea { position: absolute; inset: 0; height: 100%; overflow: hidden; resize: none; outline: none; background: none; color: transparent; caret-color: var(--text); }
    textarea::placeholder { color: var(--faint); opacity: 1; }
    textarea::selection { background: color-mix(in srgb, var(--accent) 30%, transparent); }
    .box.locked { background: var(--panel2); }
    .locked .ink b { color: var(--muted); }
    .foot { display: flex; flex: none; align-items: center; gap: 8px; padding: 8px 12px 10px; color: var(--muted); font-size: 12px; }
    .foot label { display: flex; align-items: center; gap: 8px; min-width: 0; white-space: nowrap; cursor: pointer; }
    .foot label:has(:disabled) { color: var(--faint); cursor: default; }
    .counter { display: flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .counter.long { color: var(--mod); font-weight: 620; }
    .note { display: flex; align-items: flex-start; gap: 8px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
    .note > app-icon { margin-top: 1px; }
    .note.warn { color: var(--mod); }
    .box > .note { padding: 9px 12px; border-bottom: 1px solid var(--line2); }
    .acts { display: flex; flex-wrap: wrap; gap: 2px 14px; margin-top: 2px; }
    .link { padding: 0; border: 0; border-radius: 4px; background: none; color: var(--accent); font-weight: 600; text-align: left; }
    .link:hover { text-decoration: underline; }
    .button.primary { height: 36px; min-width: 0; }
    .label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    @media (forced-colors: active) { .ink { visibility: hidden; } textarea { color: CanvasText; } }
  `,
})
export class CommitForm {
  readonly view = input.required<RepoView>();
  readonly status = input.required<RepoStatus | null>();
  readonly branch = input.required<BranchInfo | undefined>();
  protected readonly drafts = inject(Drafts);
  private readonly api = inject(Api);
  private readonly ops = inject(Ops);
  private readonly dialog = inject(Dialog);
  private readonly quiet = inject(QUIET_MS);
  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');
  private readonly box = viewChild.required<ElementRef<HTMLInputElement>>('box');
  protected readonly id = `commit-${++forms}`;
  protected readonly most = TITLE;
  protected readonly keys = /Mac/.test(navigator.platform) ? '⌘Invio' : 'Ctrl Invio';
  /** Lettura del messaggio da correggere. */
  protected readonly reading = signal(false);
  private readonly problem = signal('');
  /** Il messaggio del commit com'era quando si è cominciato a correggerlo. */
  private original: { text: string } | null = null;
  /** Il messaggio di merge proposto da git è stato tolto apposta. */
  private readonly refused = signal<string | null>(null);

  private readonly running = computed(() => this.ops.current(this.view().ws, this.view().repo));
  protected readonly committing = computed(() => this.running()?.kind === 'commit');
  private readonly draft = computed(() => this.drafts.of(this.view().repo));
  protected readonly amending = computed(() => { const { amend } = this.draft(); return amend?.on ? amend : null; });
  /** Il commit che si stava correggendo non è più l'ultimo: correggere quello nuovo cambierebbe il lavoro di un altro. Durante la propria correzione è normale. */
  protected readonly moved = computed(() => { const [amend, status] = [this.amending(), this.status()]; return !this.committing() && amend !== null && status !== null && status.error === undefined && amend.head !== status.head; });
  private readonly merging = computed(() => this.status()?.pending === 'merge');
  protected readonly text = computed(() => {
    const amend = this.amending();
    if (amend) return amend.text;
    const proposed = this.merging() ? this.status()?.message ?? '' : '';
    return this.draft().text || (proposed === this.refused() ? '' : proposed);
  });
  protected readonly lines = computed(() => { const text = this.text(); const at = text.indexOf('\n'); return at < 0 ? { title: text, rest: '' } : { title: text.slice(0, at), rest: text.slice(at) }; });
  protected readonly length = computed(() => [...this.lines().title.trimEnd()].length);
  protected readonly long = computed(() => this.length() > TITLE);
  private readonly staged = computed(() => this.view().changes().staged.length);

  /** Il commit senza branch su cui l'utente ha già confermato di voler proseguire. */
  private readonly agreed = signal<string | null>(null);
  /** Il commit non andrebbe dove si è cominciato a scriverlo, o non starebbe su nessun branch. */
  protected readonly away = computed(() => {
    const status = this.status();
    if (!status || status.error !== undefined || status.head === null || (status.pending !== null && status.pending !== 'merge')) return null;
    // Lo stato nuovo arriva un momento prima dell'esito: solo allora la bozza segue il branch scelto da qui.
    if (['createBranch', 'switch'].includes(this.running()?.kind ?? '')) return null;
    const { branch } = status;
    const amend = this.amending();
    const draft = this.draft();
    const begun = amend ? amend.branch : draft.text.trim() === '' ? undefined : draft.branch;
    if (branch === null) {
      if (!this.text().trim() && !this.staged()) return null;
      const lost = 'il commit non starebbe su nessun branch, e passando a un altro lo si perderebbe di vista. Di solito conviene prima creare un branch.';
      return { agreed: this.agreed() === `${this.view().repo} ${status.head}`, where: 'senza branch', why: begun ? `Hai cominciato questo messaggio su ${begun}, ma adesso nessun branch è attivo (HEAD staccato): ${lost}` : `Nessun branch è attivo (HEAD staccato): ${lost}` };
    }
    if (begun === undefined || begun === branch) return null;
    return { agreed: false, where: `su ${branch}`, why: begun === null ? `Hai cominciato questo messaggio con nessun branch attivo, ma adesso sei su ${branch}.` : `Hai cominciato questo messaggio su ${begun}, ma il branch attivo adesso è ${branch}.` };
  });

  protected readonly label = computed(() => { const away = this.away(); return away ? `${this.plainLabel()} ${away.where}` : this.plainLabel(); });
  private readonly plainLabel = computed(() => {
    const count = this.staged();
    const files = plural(count, 'file', 'file');
    if (this.amending()) return count ? `Correggi il commit e aggiungi ${files}` : 'Correggi il commit';
    if (this.merging()) return 'Concludi il merge';
    return count ? `Commit di ${files}` : 'Commit';
  });
  protected readonly amendWhy = computed(() => {
    const status = this.status();
    if (!status || status.error !== undefined) return 'Lo stato del repository non è ancora stato letto';
    if (status.head === null) return 'Non c’è ancora nessun commit da correggere';
    return status.pending ? `Con un ${status.pending} in sospeso l’ultimo commit non si corregge` : '';
  });
  /** Perché il commit adesso non si può fare. */
  protected readonly why = computed(() => {
    const status = this.status();
    const run = this.running();
    if (!status || status.error !== undefined) return 'Lo stato del repository non è ancora stato letto';
    if (this.view().changes().conflicts.length) return 'Ci sono file in conflitto: prima vanno risolti';
    if (status.pending !== null && status.pending !== 'merge') return `C’è un ${status.pending} in sospeso: si conclude dal terminale`;
    if (this.moved()) return 'L’ultimo commit è cambiato: scegli che cosa fare';
    if (!this.amending() && !this.merging() && !this.staged()) return 'Nessun file in stage';
    if (this.text().trim() === '') return 'Scrivi il messaggio';
    return run?.kind === 'commit' ? '' : busyReason(run);
  });
  /** Che cosa comporta correggere un commit che altri possono già avere. */
  protected readonly warning = computed(() => {
    const [status, info] = [this.status(), this.branch()];
    if (!this.amending() || this.moved() || !status || status.branch === null) return '';
    if (info?.upstream && !info.gone && status.ahead === 0) {
      const where = refName(info.upstream);
      return isShielded(shortRef(info.upstream), status.integration) ? `Questo commit è già su ${where}, dove il push forzato non è permesso: la versione corretta non si potrà inviare.`
        : `Questo commit è già su ${where}: dopo la correzione servirà un push forzato.`;
    }
    return info?.state === 'new' ? `Questo commit fa già parte di ${integrationName(status.integration)}: correggendolo ne crei un’altra versione.` : '';
  });
  protected readonly kept = computed(() => this.problem() || (this.drafts.problem() ? `Il messaggio non si riesce a salvare: ricaricando la pagina si perderebbe. ${this.drafts.problem()}`
    : this.text().length > MAX_DRAFT ? `Il messaggio è molto lungo: ricaricando la pagina ne resterebbero i primi ${MAX_DRAFT.toLocaleString('it')} caratteri.` : ''));

  constructor() {
    // Un'altra finestra può aver scritto una bozza da quando questa è aperta.
    effect(() => { this.view(); untracked(() => { this.problem.set(''); void this.drafts.refresh(); }); });
    // Assegnare lo stesso testo sposterebbe il cursore in fondo: il legame [value] lo evita, ma non vede ciò che si scrive.
    effect(() => { const text = this.text(); const field = this.field().nativeElement; if (field.value !== text) field.value = text; });
  }

  focus(): void { this.field().nativeElement.focus(); }
  protected first(text: string): string { const line = text.trim().split('\n')[0]!; return line.length > 60 ? `${line.slice(0, 60)}…` : line; }

  protected write(text: string): void {
    const { repo } = this.view();
    const amend = this.amending();
    if (amend) { this.drafts.write(repo, { amend: { ...amend, text } }); return; }
    this.refused.set(text === '' ? this.status()?.message ?? null : null);
    this.drafts.write(repo, { text, ...(this.draft().text.trim() === '' ? { branch: this.status()?.branch } : {}) });
  }

  protected async toggle(on: boolean): Promise<void> {
    const { ws, repo } = this.view();
    const { amend } = this.draft();
    this.problem.set('');
    if (!on) {
      // Un testo cambiato si ritrova riprendendo la correzione; uno rimasto uguale non è una bozza.
      const edited = amend !== null && amend.head === this.status()?.head && amend.text !== this.original?.text;
      this.drafts.write(repo, { amend: edited ? { ...amend, on: false } : null });
      return;
    }
    const head = this.status()?.head;
    if (!head) return;
    if (amend?.head === head) { this.drafts.write(repo, { amend: { ...amend, on: true } }); return; }
    this.reading.set(true);
    try {
      const { body } = await this.api.commit(ws, repo, head);
      this.original = { text: body };
      // Se intanto si è passati a un altro repository, la scelta resta di questo.
      this.drafts.write(repo, { amend: { head, text: body, on: true, branch: this.status()?.branch } });
    } catch (error) { this.problem.set(`Il messaggio dell’ultimo commit non si riesce a leggere. ${error instanceof Error ? error.message : String(error)}`); } finally {
      this.reading.set(false);
      // Il clic l'ha già segnata: se non è riuscito il segno va tolto.
      this.box().nativeElement.checked = this.amending() !== null;
    }
  }

  /** Il testo scritto vale per il commit che adesso è l'ultimo. */
  protected follow(): void {
    const [amend, head] = [this.amending(), this.status()?.head];
    if (amend && head) this.drafts.write(this.view().repo, { amend: { ...amend, head, branch: this.status()?.branch } });
  }

  protected key(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (!event.repeat && !event.isComposing) void this.commit();
  }

  protected async commit(): Promise<void> {
    const status = this.status();
    const view = this.view();
    // Appena lo stage è cambiato per mano di altri il pulsante dice già un'altra cosa: si lascia il tempo di leggerla.
    if (!status || this.why() || view.unsettled('stage', this.quiet) || this.dialog.openDialogs.length) return;
    const { head, branch, pending, staged = null } = status;
    // Deciso adesso: se mentre si conferma cambia qualcosa, il server si ferma.
    const operation: Operation = { op: 'commit', message: this.text(), amend: this.amending() !== null, seen: { head, branch, pending, staged } };
    const away = this.away();
    if (away && !away.agreed) {
      if (!await ask(this.dialog, { heading: `Fare il commit ${away.where}?`, text: away.why, action: this.label() })) return;
      const { amend } = this.drafts.of(view.repo);
      if (branch === null) this.agreed.set(`${view.repo} ${head}`);
      else this.drafts.write(view.repo, amend?.on ? { amend: { ...amend, branch } } : { branch });
    }
    this.drafts.flush();
    view.act(view.changes().staged.map((f) => f.path));
    this.ops.start(view.ws, view.repo, operation, 'commit');
  }
}
