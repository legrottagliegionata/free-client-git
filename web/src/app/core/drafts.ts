import { computed, DestroyRef, inject, Service, signal } from '@angular/core';
import type { Drafts as Saved, RepoId, SavedDraft } from '../../../../shared/api';
import { Api, type DraftChange } from './api';

/** Di più non se ne conserva: il testo che si sta scrivendo resta comunque intero nella finestra. */
export const MAX_DRAFT = 8_000;
const SAVE_MS = 400;
const RETRY_MS = 5_000;
const NAME_KEY = 'gitworkspaces-window';

export type Amending = NonNullable<SavedDraft['amend']>;
export interface Draft { text: string; amend: Amending | null; /** Il branch su cui la si è cominciata: null con HEAD staccato, assente se non si sa. */ branch?: SavedDraft['branch'] }
interface From { window: string; at: number }
/** Ciò che si scrive in questa finestra. from: la bozza di un'altra da cui si è partiti, che non serve più appena la propria è salvata. */
interface Own extends Draft { from: From | null }

const EMPTY: Draft = { text: '', amend: null };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const blank = (draft: Draft) => draft.text.trim() === '' && draft.amend === null;

function kept(text: string): string {
  if (text.length <= MAX_DRAFT) return text;
  return text.slice(0, MAX_DRAFT - Number(/[\uD800-\uDBFF]/.test(text[MAX_DRAFT - 1]!)));
}

// Il nome passa alla pagina ricaricata, ma non a una scheda duplicata: sta nella memoria della scheda solo mentre la pagina cambia.
function takeName(): string {
  try {
    const name = sessionStorage.getItem(NAME_KEY);
    sessionStorage.removeItem(NAME_KEY);
    if (name) return name;
  } catch { /* vietata: si perde solo il ricordo */ }
  return crypto.randomUUID();
}

/**
 * Le bozze dei messaggi di commit, una per repository e per finestra. Sopravvivono a ricaricamenti e riavvii; una finestra nuova
 * parte dall'ultima scritta. Se ne vanno solo con un commit riuscito, o se l'utente svuota il campo.
 */
@Service()
export class Drafts {
  private readonly api = inject(Api);
  private readonly name = takeName();
  private readonly saved = signal<Saved>({});
  private readonly own = signal<ReadonlyMap<RepoId, Own>>(new Map());
  /** Quando è stata salvata l'ultima volta la bozza di questa finestra. */
  private readonly mine = new Map<RepoId, number>();
  private readonly unsaved = new Set<RepoId>();
  /** Bozze di altre finestre da togliere, o testi da mettere da parte, insieme al prossimo salvataggio. */
  private readonly extra = new Map<RepoId, DraftChange[string]>();
  private loaded = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private turn: Promise<void> = Promise.resolve();
  /** Perché le bozze non si riescono a salvare. */
  readonly problem = signal<string | null>(null);

  constructor() {
    const life = new AbortController();
    const { signal } = life;
    inject(DestroyRef).onDestroy(() => { life.abort(); clearTimeout(this.timer); });
    window.addEventListener('pagehide', () => this.leave(), { signal });
    window.addEventListener('pageshow', () => { try { sessionStorage.removeItem(NAME_KEY); } catch { /* vietata */ } }, { signal });
    window.addEventListener('focus', () => void this.refresh(), { signal });
  }

  /** Dalle bozze salvate: quella di questa finestra, o l'ultima scritta altrove. */
  private readonly starting = computed(() => new Map(Object.entries(this.saved()).map(([repo, windows]): [RepoId, Own] => {
    const [window, { text, amend, at, branch }] = Object.entries(windows).sort((a, b) => Number(b[0] === this.name) - Number(a[0] === this.name) || b[1].at - a[1].at)[0]!;
    return [repo, { text, amend, branch, from: window === this.name ? null : { window, at } }];
  })));
  private find(repo: RepoId): Own | undefined { return this.own().get(repo) ?? this.starting().get(repo); }

  of(repo: RepoId): Draft { return this.find(repo) ?? EMPTY; }

  /** Un'altra bozza per lo stesso repository, diversa da quella che si vede: l'ha scritta un'altra finestra. */
  other(repo: RepoId): SavedDraft | null { return this.others(repo)[0]?.[1] ?? null; }
  private others(repo: RepoId): [string, SavedDraft][] {
    const current = this.find(repo);
    return Object.entries(this.saved()[repo] ?? {}).filter(([window, d]) => window !== this.name && window !== current?.from?.window && d.text.trim() !== '' && d.text !== current?.text)
      .sort((a, b) => b[1].at - a[1].at);
  }

  write(repo: RepoId, change: Partial<Draft>): void {
    const before = this.find(repo) ?? { ...EMPTY, from: null };
    this.own.update((all) => new Map(all).set(repo, { ...before, ...change }));
    this.touch(repo);
  }

  /** L'utente ha cambiato branch da qui: ciò che stava scrivendo su quello di prima è per quello nuovo. */
  follow(repo: RepoId, from: string | null, to: string): void {
    const draft = this.find(repo);
    if (!draft) return;
    const { text, amend, branch } = draft;
    const change: Partial<Draft> = { ...(text.trim() !== '' && branch === from ? { branch: to } : {}), ...(amend?.branch === from ? { amend: { ...amend!, branch: to } } : {}) };
    if (Object.keys(change).length) this.write(repo, change);
  }

  /** Passa all'altra bozza; quella che si vedeva prende il suo posto. */
  takeOther(repo: RepoId): void {
    const found = this.others(repo)[0];
    if (!found) return;
    const [window, { text, at, branch }] = found;
    const before = this.find(repo);
    if (before?.text.trim()) this.add(repo, crypto.randomUUID(), { text: kept(before.text), at: Date.now(), branch: before.branch, amend: null });
    if (before?.from) this.add(repo, before.from.window, { gone: before.from.at });
    this.own.update((all) => new Map(all).set(repo, { text, amend: null, branch, from: { window, at } }));
    this.touch(repo);
  }

  /** Salva subito: il server riconosce la bozza di un commit riuscito solo se l'ha già, e la finestra può chiudersi prima dell'esito. */
  flush(): void {
    if (!this.unsaved.size) return;
    clearTimeout(this.timer);
    void this.inTurn(() => this.save());
  }

  /** Un commit con questo messaggio è riuscito: la sua bozza non serve più, nemmeno dove era stata copiata. Un testo cambiato nel frattempo resta. */
  committed(repo: RepoId, message: string, amend: boolean): void {
    this.clear(repo, message, amend);
    if (!this.loaded) void this.refresh().then(() => this.clear(repo, message, amend));
  }

  private clear(repo: RepoId, message: string, amend: boolean): void {
    const current = this.find(repo);
    if (amend) {
      if (current?.amend?.text === message) this.write(repo, { amend: null });
      return;
    }
    if (current?.text === message) this.write(repo, { text: '', branch: undefined });
    for (const [window, d] of Object.entries(this.saved()[repo] ?? {})) {
      if (window === this.name || d.text !== message || d.amend !== null) continue;
      this.add(repo, window, { gone: d.at });
      this.touch(repo);
    }
  }

  /** Rilegge le bozze salvate: un'altra finestra può averne scritte. Ciò che si sta scrivendo qui non cambia. */
  refresh(): Promise<void> {
    return this.inTurn(async () => {
      if (this.api.expired()) return;
      try { this.accept(await this.api.ui()); } catch { /* resta ciò che si sapeva; se il server non risponde lo dice già l'avviso di connessione */ }
    });
  }

  private accept(ui: Record<string, unknown>): void {
    const { drafts } = ui;
    this.saved.set(isRecord(drafts) ? drafts as Saved : {});
    this.loaded = true;
    for (const [repo, windows] of Object.entries(this.saved())) {
      const at = windows[this.name]?.at;
      if (at !== undefined) this.mine.set(repo, at);
    }
  }

  private inTurn(work: () => Promise<void>): Promise<void> { return this.turn = this.turn.then(work); }

  private add(repo: RepoId, window: string, value: DraftChange[string][string]): void {
    this.extra.set(repo, { ...this.extra.get(repo), [window]: value });
  }

  private touch(repo: RepoId): void {
    this.unsaved.add(repo);
    this.later(SAVE_MS);
  }
  private later(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.inTurn(() => this.save()), ms);
  }

  private change(): DraftChange {
    const at = Date.now();
    return Object.fromEntries([...this.unsaved].map((repo) => {
      const own = this.own().get(repo);
      const change: DraftChange[string] = { ...this.extra.get(repo) };
      if (own?.from) change[own.from.window] = { gone: own.from.at };
      if (own && !blank(own)) change[this.name] = { text: kept(own.text), at, branch: own.branch, amend: own.amend && { ...own.amend, text: kept(own.amend.text) } };
      else if (own && this.mine.has(repo)) change[this.name] = { gone: this.mine.get(repo)! };
      return [repo, change];
    }));
  }

  private async save(): Promise<void> {
    if (!this.unsaved.size) return;
    const drafts = this.change();
    const written = new Map([...this.unsaved].map((repo) => [repo, this.own().get(repo)]));
    const extra = new Map(this.extra);
    this.unsaved.clear();
    this.extra.clear();
    try {
      this.accept(await this.api.saveUi({ drafts }));
      this.problem.set(null);
      this.own.update((all) => new Map([...all].map(([repo, own]) => [repo, written.has(repo) && own.from === written.get(repo)?.from ? { ...own, from: null } : own])));
      // Una risposta persa può aver lasciato sul server una bozza che qui non c'è più.
      for (const repo of written.keys()) { const own = this.own().get(repo); if (own && blank(own) && this.saved()[repo]?.[this.name]) this.touch(repo); }
    } catch (error) {
      for (const repo of written.keys()) this.unsaved.add(repo);
      for (const [repo, more] of extra) this.extra.set(repo, { ...more, ...this.extra.get(repo) });
      if (!this.api.expired()) this.problem.set(error instanceof Error ? error.message : String(error));
      this.later(RETRY_MS);
    }
  }

  private leave(): void {
    try { sessionStorage.setItem(NAME_KEY, this.name); } catch { /* vietata */ }
    // Anche se un salvataggio è in corso: se arriva dopo, porta lo stesso testo o uno più nuovo.
    if (this.unsaved.size) this.api.saveUi({ drafts: this.change() }, true).catch(() => {});
  }
}
