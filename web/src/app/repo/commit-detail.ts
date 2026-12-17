import { Component, computed, effect, input, output, signal, viewChild } from '@angular/core';
import { plural } from '../core/repos';
import { Copy } from '../ui/copy';
import { Empty } from '../ui/empty';
import { Hint } from '../ui/hint';
import { Icon } from '../ui/icon';
import { SearchField } from '../ui/search-field';
import type { Signature } from '../../../../shared/api';
import { exactDate } from './dates';
import { FileList } from './file-list';
import { noFiles } from './files';
import { labelsOf, type LabelKind } from './labels';
import { personOf } from './people';
import type { RepoView } from './repo-view';

/** Con più file di così compare il filtro. */
const MANY = 10;
/** Quanti file si devono vedere comunque, se ci sono. */
const ROOM = 7;
const ICONS: Record<LabelKind, 'branch' | 'cloud' | 'tag' | 'commit'> = { head: 'commit', branch: 'branch', remote: 'cloud', tag: 'tag' };

/** Tutto ciò che si sa del commit scelto, e i suoi file. */
@Component({
  selector: 'app-commit-detail',
  imports: [Copy, Empty, FileList, Hint, Icon, SearchField],
  template: `
    @if (about(); as it) {
      <div class="about" tabindex="0" role="group" aria-label="Messaggio e dati del commit" [style.max-height]="'max(45%, calc(100% - ' + it.below + 'px))'">
        <h2>{{ it.subject }}</h2>
        @if (it.body) { <p class="body">{{ it.body }}</p> }
        @if (it.labels.length) {
          <div class="labels">
            @for (label of it.labels; track $index) { <span class="ref" [class]="label.kind" [appHint]="label.about"><app-icon class="small" [name]="icons[label.kind]" />@if (label.remotes.length) { <app-icon class="small" name="cloud" /> }<span>{{ label.full }}</span></span> }
          </div>
        }
        @for (one of it.people; track $index) {
          <div class="person">
            <span class="face" aria-hidden="true" [attr.data-color]="one.person.color">{{ one.person.initials }}</span>
            <div><p><b>{{ one.name }}</b> <span class="mail">{{ one.email }}</span></p><p class="muted">{{ one.what }}</p></div>
          </div>
        }
        <dl>
          <div><dt>Commit</dt><dd class="mono"><span class="hash" [appHint]="it.sha">{{ it.sha }}</span><app-copy [text]="it.sha" label="Copia l’hash del commit" /></dd></div>
          <div><dt>{{ it.parents.length === 1 ? 'Genitore' : 'Genitori' }}</dt><dd>
            @for (parent of it.parents; track $index) { <button type="button" class="parent mono" [attr.aria-label]="'Vai al commit ' + parent" [appHint]="'Vai al commit\\n' + parent" (click)="reach.emit(parent)">{{ parent.slice(0, 8) }}</button> }
            @empty { <span class="muted">{{ view().log.shallow() ? 'Nessuno qui: il clone è parziale' : 'Nessuno: è il primo commit' }}</span> }
          </dd></div>
        </dl>
        @if (it.parents.length > 1) { <p class="note"><app-icon name="worktree" /><span>Unisce {{ it.parents.length }} commit. File e differenze sono rispetto al primo genitore, <span class="mono">{{ it.parents[0]!.slice(0, 8) }}</span>.</span></p> }
      </div>
      @if (it.files; as all) {
        <div class="title">
          <h2>File<span class="muted">{{ all.count }}</span></h2>
          @if (all.counted) { <span class="count" [attr.aria-label]="all.about" role="img">@if (all.added) { <span class="added">+{{ all.added }}</span> } @if (all.removed) { <span class="removed">−{{ all.removed }}</span> }</span> }
        </div>
        @if (all.count > many) { <app-search-field label="Filtra i file del commit" placeholder="Filtra i file" [value]="query()" (valueChange)="query.set($event)" /> }
        @if (files().length) { <app-file-list [files]="files()" label="File del commit" [chosen]="view().file()?.key ?? null" (choose)="view().choose($event)" /> }
        @else { <p class="none muted" role="status">{{ all.count ? 'Nessun file corrisponde al filtro.' : all.nothing }}</p> }
      } @else { <p class="unseen" role="status">Lettura dei file del commit…</p> }
    } @else if (view().detail.error(); as why) {
      <app-empty class="compact" icon="warn" heading="Il commit non si riesce a leggere" role="alert"><p>{{ why }}</p><button type="button" class="button small again" (click)="view().retryDetail()"><app-icon name="reload" />Riprova</button></app-empty>
    } @else if (view().detail.busy()) {
      <p class="unseen" role="status">Lettura del commit…</p>
      <div class="waiting" aria-hidden="true"><span class="bone"></span><span class="bone"></span><span class="bone"></span><span class="bone"></span></div>
    } @else {
      <app-empty class="compact" icon="commit" heading="Nessun commit scelto"><p>Scegline uno nel grafo per vederne messaggio, autore e file.</p></app-empty>
    }
  `,
  styles: `
    :host { display: flex; flex: 1; flex-direction: column; min-height: 0; padding: 0 10px 10px; }
    .about { flex: none; margin: 8px 0 0; padding: 12px; overflow: hidden auto; border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); overflow-wrap: anywhere; }
    .about:focus-visible { outline-offset: -2px; }
    .about > h2 { font-size: 13.5px; line-height: 19px; }
    .body { margin-top: 7px; color: var(--muted); font-size: 12.5px; white-space: pre-wrap; }
    .labels { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 10px; }
    .person { display: flex; align-items: center; gap: 9px; margin-top: 12px; font-size: 12px; }
    .person div { min-width: 0; }
    .person b { font-weight: 620; }
    .mail { margin-left: 4px; color: var(--muted); }
    .face { display: grid; flex: none; place-items: center; width: 28px; height: 28px; border-radius: 50%; color: var(--on-solid); font-size: 10.5px; font-weight: 700; }
    dl { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; margin-top: 12px; padding-top: 8px; border-top: 1px solid var(--line2); font-size: 12px; }
    dl div { display: flex; align-items: center; min-height: 26px; }
    dt { flex: none; width: 68px; color: var(--muted); }
    dd { display: flex; flex: 1; flex-wrap: wrap; align-items: center; gap: 2px 6px; min-width: 0; }
    dd.mono { flex-wrap: nowrap; }
    .hash { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .parent { margin-left: -5px; height: 20px; padding: 0 5px; border: 0; border-radius: 4px; background: none; color: var(--accent); }
    .parent:hover { background: var(--accent-bg); text-decoration: underline; }
    .note { display: flex; gap: 8px; margin-top: 8px; padding: 8px 10px; border-radius: 7px; background: var(--panel2); color: var(--muted); font-size: 12px; }
    .note app-icon { margin-top: 1px; }
    .title { display: flex; flex: none; align-items: center; justify-content: space-between; height: 36px; padding: 0 2px; }
    .title h2 { display: flex; gap: 7px; font-size: 12.5px; }
    .title .muted { font-weight: 500; }
    .count { display: flex; gap: 6px; font-size: 12px; font-variant-numeric: tabular-nums; font-weight: 620; }
    .added { color: var(--up); }
    .removed { color: var(--bad); }
    app-search-field { flex: none; height: 28px; margin-bottom: 8px; }
    app-file-list { flex: 0 1 auto; }
    .none { padding: 4px 2px; font-size: 12px; }
    .again { margin-top: 8px; }
    app-empty { flex: 1; }
    .waiting { display: grid; gap: 14px; padding: 22px 12px; }
    .waiting .bone:nth-child(2n) { width: 85%; }
    [data-color="0"] { background: var(--ws-0); } [data-color="1"] { background: var(--ws-1); } [data-color="2"] { background: var(--ws-2); } [data-color="3"] { background: var(--ws-3); }
    [data-color="4"] { background: var(--ws-4); } [data-color="5"] { background: var(--ws-5); }
  `,
})
export class CommitDetail {
  readonly view = input.required<RepoView>();
  readonly branch = input.required<string | null>();
  /** Scelto un genitore: il grafo deve mostrarlo. */
  readonly reach = output<string>();
  private readonly list = viewChild(FileList);
  protected readonly icons = ICONS;
  protected readonly many = MANY;
  protected readonly query = signal('');

  /** Ciò che si sa del commit scelto: finché i dettagli non arrivano, quello che dice il grafo. */
  protected readonly about = computed(() => {
    const view = this.view();
    const [detail, row] = [view.shown(), view.row()];
    const labels = labelsOf(view.refs(), this.branch());
    if (!detail) {
      if (!row || view.detail.error() !== null) return null;
      const author = { what: exactDate(row.date), name: row.author, email: '', person: personOf(row.author) };
      return { sha: row.sha, parents: row.parents, subject: row.subject || 'Senza messaggio', body: '', labels, people: [author], below: 0, files: null };
    }
    const { sha, parents, author, committer, files } = detail;
    const [subject = '', ...rest] = detail.body.split('\n');
    const person = (what: string, who: Signature) => ({ what, name: who.name, email: who.email, person: personOf(who.name) });
    const same = author.name === committer.name && author.email === committer.email;
    // Dopo un amend o un rebase la data in cui il commit è stato registrato non è quella in cui è stato scritto.
    const [written, recorded] = [exactDate(author.date), exactDate(committer.date)];
    const people = same ? [person(written === recorded ? written : `Scritto ${written}, registrato ${recorded}`, author)]
      : [person(`Scritto ${written}`, author), person(`Registrato ${recorded}`, committer)];
    const sum = (side: 'added' | 'removed') => files.reduce((total, f) => total + (f[side] ?? 0), 0);
    const [added, removed] = [sum('added'), sum('removed')];
    return {
      sha, parents, subject: subject || 'Senza messaggio', body: rest.join('\n').trim(), labels, people,
      // Posto per il titolo, il filtro e qualche file anche sotto un messaggio molto lungo.
      below: 52 + (files.length > MANY ? 36 : 0) + Math.min(ROOM, Math.max(1, files.length)) * 29,
      files: { count: files.length, counted: files.some((f) => f.added !== null), added, removed, about: `${plural(added, 'riga aggiunta', 'righe aggiunte')}, ${plural(removed, 'tolta', 'tolte')}`, nothing: noFiles(parents.length) },
    };
  });
  protected readonly files = computed(() => {
    const words = this.query().toLowerCase().split(/\s+/).filter(Boolean);
    return this.view().files().filter((f) => words.every((w) => `${f.old ?? ''} ${f.path}`.toLowerCase().includes(w)));
  });

  constructor() {
    // Il filtro era per i file di un altro commit.
    effect(() => { this.view().selected(); this.query.set(''); });
  }

  focus(): void { this.list()?.focus(); }
}
