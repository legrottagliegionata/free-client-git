import { Dialog } from '@angular/cdk/dialog';
import { afterRenderEffect, Component, computed, DestroyRef, effect, ElementRef, inject, input, output, signal, untracked, viewChild } from '@angular/core';
import { Ops, type OpRun } from '../core/ops';
import { Busy } from '../ui/busy';
import { ask } from '../ui/confirm';
import { Hint } from '../ui/hint';
import { Icon, type IconName } from '../ui/icon';
import { describeRun, runningText } from './op-words';

/** Quanto resta un successo prima di andarsene da solo. */
const SUCCESS_MS = 5_000;
/** Da quando un'interruzione dura abbastanza da volerla forzare. */
const LATE_MS = 3_000;
/** Operazioni in cui git esegue gli hook del repository. */
const WITH_HOOKS = new Set(['commit', 'push', 'forcePush', 'pull', 'switch', 'createBranch']);
const ICONS: Record<'ok' | 'bad' | 'doubt', IconName> = { ok: 'check', bad: 'warn', doubt: 'info' };

/**
 * Un'operazione in corso, con il suo output e il modo di interromperla; poi il suo esito: che cosa è successo e che cosa fare. Un
 * successo se ne va da solo, il resto rimane finché non lo si chiude.
 */
@Component({
  selector: 'app-job-output',
  imports: [Busy, Hint, Icon],
  template: `
    @if (said(); as it) {
      <div class="line" [class]="it.tone" [attr.role]="it.tone === 'ok' ? null : 'alert'">
        <app-icon [name]="icons[it.tone]" />
        <div class="text">
          <p class="title">{{ it.title }}</p>
          @if (it.remote) { <p class="remote"><span class="unseen">Il remoto risponde: </span>{{ it.remote }}</p> }
          @if (it.text) { <p>{{ it.text }}</p> }
          @if (it.files.length) { <ul tabindex="0" aria-label="File">@for (file of it.files; track file) { <li>{{ file }}</li> }</ul> }
          @if (it.next) { <p>{{ it.next }}</p> }
          @if ((!plain() && (it.retry || it.fetch)) || run().output()) {
            <p class="acts">
              @if (!plain() && it.retry && run().operation) { <button type="button" class="button small" (click)="again.emit(run())"><app-icon name="reload" />Riprova</button> }
              @if (!plain() && it.fetch) { <button type="button" class="button small" (click)="fetch()"><app-icon name="sync" />Fetch</button> }
              @if (run().output()) { <button type="button" class="link" [attr.aria-expanded]="open()" (click)="run().open.set(!open())">Output di git<app-icon class="small" [name]="open() ? 'expand' : 'right'" /></button> }
            </p>
          }
        </div>
        @if (!plain()) { <button type="button" class="button bare small close" aria-label="Chiudi l’avviso" appHint="Chiudi" (click)="close()"><app-icon class="small" name="x" /></button> }
      </div>
    } @else {
      <div class="line running">
        <div class="doing"><span class="ring" aria-hidden="true"></span><p class="title" role="status">{{ doing() }}</p><span class="since" aria-hidden="true">{{ since() }}</span></div>
        <div class="controls">
        @if (run().output()) { <button type="button" class="link" [attr.aria-expanded]="open()" (click)="run().open.set(!open())">Output<app-icon class="small" [name]="open() ? 'expand' : 'right'" /></button> }
        @if (late()) { <button type="button" class="button small" (click)="stopNow()">Ferma subito</button> }
        @else { <button type="button" class="button small" [appBusy]="run().cancelling()" (click)="ops.cancel(run())"><app-icon class="small" name="x" />Interrompi</button> }</div>
      </div>
      @if (run().problem(); as text) { <p class="problem" role="alert">{{ text }}</p> }
    }
    @if (open() && run().output()) { <pre #text tabindex="0" aria-label="Output di git" (scroll)="scrolled()">{{ run().output() }}</pre> }
  `,
  styles: `
    :host { --tint: var(--accent); display: flex; flex: none; flex-direction: column; min-height: 36px; overflow: hidden auto; border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); font-size: 12px; }
    /* L'output si accorcia, ma qualche riga resta. */
    :host(:has(pre)) { min-height: 104px; }
    :host(.flat) { border-bottom: 1px solid var(--line); border-radius: 0; box-shadow: none; }
    .line { display: flex; flex: none; align-items: flex-start; gap: 9px; padding: 9px 8px 9px 12px; }
    .line > app-icon { margin-top: 1px; }
    .ok { color: var(--up); }
    .ok, .bad, .doubt { box-shadow: inset 3px 0 currentColor; }
    .bad { background: var(--bad-bg); color: var(--bad); }
    .doubt { background: var(--mod-bg); color: var(--mod); }
    .text { display: grid; flex: 1; gap: 4px; min-width: 0; color: var(--text); overflow-wrap: anywhere; }
    .title { font-weight: 620; }
    .remote { white-space: pre-line; font-weight: 600; }
    ul { max-height: 108px; overflow: auto; margin: 2px 0; padding: 4px 8px; border-radius: var(--radius-small); background: var(--panel); font: 11.5px/18px var(--mono); }
    .acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 3px; }
    .button.small { height: 26px; font-size: 12px; }
    .close { width: 24px; height: 24px; margin: -3px 0; }
    .bad .close, .doubt .close { color: inherit; }
    .link { display: inline-flex; flex: none; align-items: center; gap: 4px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--accent); font-weight: 600; white-space: nowrap; }
    .link:hover { text-decoration: underline; }
    /* Dove non c'è posto per tutto i comandi vanno sotto: che cosa è in corso e da quanto si legge sempre. */
    .running { flex-wrap: wrap; align-items: center; gap: 4px 9px; padding: 5px 8px 5px 12px; }
    .doing { display: flex; flex: 1 1 auto; align-items: center; gap: 9px; min-width: 0; max-width: 100%; min-height: 26px; }
    .controls { display: flex; flex: none; align-items: center; gap: 9px; margin-left: auto; }
    .running .title { min-width: 0; overflow-wrap: anywhere; }
    .since { flex: none; margin-left: -2px; color: var(--muted); font-weight: 500; font-variant-numeric: tabular-nums; }
    .ring { flex: none; width: 13px; height: 13px; border: 2px solid color-mix(in srgb, var(--accent) 28%, transparent); border-top-color: var(--accent); border-radius: 50%; }
    @media (prefers-reduced-motion: no-preference) { .ring { animation: spin .8s linear infinite; } }
    @keyframes spin { to { transform: rotate(1turn); } }
    .problem { padding: 0 12px 8px; color: var(--bad); }
    pre { flex: 0 1 auto; min-height: 38px; max-height: 190px; margin: 0; overflow: auto; padding: 8px 12px; border-top: 1px solid var(--line); background: var(--panel2); color: var(--text); font: 11.5px/17px var(--mono); overflow-wrap: anywhere; white-space: pre-wrap; }
  `,
  host: { '(mouseenter)': 'held.set(true)', '(mouseleave)': 'held.set(false)', '(focusin)': 'held.set(true)', '(focusout)': 'held.set(false)' },
})
export class JobOutput {
  readonly run = input.required<OpRun>();
  /** In una finestra, che ha già i propri pulsanti per chiudere e riprovare. */
  readonly plain = input(false);
  /** Si vuole riprovare. Che cosa mandare lo decide chi lo mostra, da ciò che c'è adesso: la richiesta di prima può essere vecchia. */
  readonly again = output<OpRun>();
  protected readonly ops = inject(Ops);
  private readonly dialog = inject(Dialog);
  protected readonly icons = ICONS;
  /** Lo si sta leggendo: non se ne va. */
  protected readonly held = signal(false);
  private readonly text = viewChild<ElementRef<HTMLElement>>('text');
  private readonly about = computed(() => { const run = this.run(); return { operation: run.operation, kind: run.kind, job: run.job() }; });
  protected readonly said = computed(() => { const run = this.run(); return run.ended() ? describeRun(this.about(), run.outcome(), run.output()) : null; });
  protected readonly doing = computed(() => {
    const { kind, cancelling } = this.run();
    if (cancelling()) return WITH_HOOKS.has(kind) ? 'Interruzione in corso: l’hook sta finendo' : `${runningText(this.about())}: interruzione…`;
    return `${runningText(this.about())}${kind === 'mergetool' ? '' : ' in corso'}`;
  });
  /** L'interruzione dura: si può non aspettare più. */
  protected readonly late = computed(() => { const at = this.run().stopping(); return at !== null && this.now() - at >= LATE_MS; });
  /** Durante un commit gli hook raccontano che cosa fanno; per il resto l'output serve solo se qualcosa non va. */
  protected readonly open = computed(() => this.run().open() ?? (this.said()?.openOutput ?? this.run().kind === 'commit'));
  private readonly now = signal(Date.now());
  protected readonly since = computed(() => { const s = Math.floor((this.now() - this.run().started) / 1000); return s < 3 ? '' : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; });
  /** L'output si segue, finché non si torna indietro a leggerlo. */
  private following = true;

  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 1_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
    effect((clean) => {
      if (this.said()?.tone !== 'ok' || this.held() || this.run().open()) return;
      const leaving = setTimeout(() => untracked(() => this.close()), SUCCESS_MS);
      clean(() => clearTimeout(leaving));
    });
    afterRenderEffect({ write: () => {
      const element = this.text()?.nativeElement;
      this.run().output();
      if (element && this.following) element.scrollTop = element.scrollHeight;
    } });
  }

  protected async stopNow(): Promise<void> {
    const run = this.run();
    if (await ask(this.dialog, {
      heading: 'Fermare subito?',
      text: 'Alcuni hook, come lint-staged, mettono da parte le modifiche non in stage e le rimettono alla fine. Fermandolo adesso potrebbero non tornare nella cartella: in quel caso si cercano con git stash list. Tra pochi secondi si ferma comunque.',
      action: 'Ferma subito',
    })) this.ops.stopNow(run);
  }
  protected scrolled(): void { const { scrollTop, scrollHeight, clientHeight } = this.text()!.nativeElement; this.following = scrollTop + clientHeight >= scrollHeight - 8; }
  protected close(): void { this.ops.dismiss(this.run()); }
  protected fetch(): void { const { ws, repo, place } = this.run(); this.ops.start(ws, repo, { op: 'fetch' }, place); }
}
