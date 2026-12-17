import { Component, input } from '@angular/core';
import type { GroupResult, GroupRow } from '../../../../shared/api';
import { targetKey, type GroupRun } from '../core/runs';
import { Icon, type IconName } from '../ui/icon';
import { remoteWords } from './remote-words';
import { WORDS } from './run-names';
import { TargetTitle } from './target-title';

/** Esiti di un'azione di gruppo, riga per riga man mano che arrivano. L'altezza delle righe non cambia quando un'azione riesce. */
@Component({
  selector: 'app-run-results',
  imports: [Icon, TargetTitle],
  template: `
    <ul>
      @for (row of run().rows; track key(row)) {
        @let result = run().results().get(key(row));
        @let said = result ? remoteWords(result) : '';
        <li class="result" [class.flat]="row.target.ref === null" [class.bad]="failed(result)" [attr.data-row]="key(row)">
          <app-icon class="sort" [name]="iconOf(result)" [class.ok]="result?.ok" [class.bad]="failed(result)" />
          <app-target-title [ws]="run().ws" [action]="run().action" [row]="row" [brief]="true" />
          @if (said) { <p class="said"><app-icon name="cloud" /><span class="unseen">Il remoto risponde: </span><span>{{ said }}</span></p> }
          <p class="outcome" [class.muted]="said">{{ result ? result.message : waiting(row) }}</p>
          @if (result?.output; as output) { <details [open]="failed(result) && !said && run().outcomes().failed === 1"><summary>Output di git</summary><pre tabindex="0">{{ output }}</pre></details> }
        </li>
      }
    </ul>
  `,
  styles: `
    ul { border-radius: 9px; background: var(--panel); box-shadow: 0 0 0 1px var(--line); }
    li { display: grid; grid-template-columns: 15px minmax(130px, 210px) 1fr; column-gap: 12px; align-items: center; min-height: 38px; padding: 7px 14px 7px 13px; }
    li + li { border-top: 1px solid var(--line2); }
    .sort { color: var(--faint); }
    .sort.ok { color: var(--up); }
    .sort.bad { color: var(--bad); }
    .said, .outcome, details { grid-column: 2 / -1; }
    .said { display: flex; gap: 7px; padding-top: 4px; color: var(--bad); font-weight: 600; overflow-wrap: anywhere; white-space: pre-line; }
    .said app-icon { margin-top: 2px; }
    .outcome { padding-top: 2px; color: var(--muted); overflow-wrap: anywhere; }
    .bad .outcome:not(.muted) { color: var(--bad); }
    .flat .outcome { grid-column: 3 / -1; padding: 0; }
    .flat details { grid-column: 3 / -1; }
    details { min-width: 0; margin-top: 4px; font-size: 12px; }
    summary { width: max-content; border-radius: 4px; color: var(--accent); cursor: pointer; }
    pre { max-height: 190px; margin: 6px 0 4px; overflow: auto; padding: 9px 11px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel2); color: var(--text); font: 12px/18px var(--mono); overflow-wrap: anywhere; white-space: pre-wrap; }
  `,
})
export class RunResults {
  readonly run = input.required<GroupRun>();
  protected readonly remoteWords = remoteWords;
  protected readonly key = (row: GroupRow) => targetKey(row.target);
  protected readonly failed = (result: GroupResult | undefined) => result !== undefined && !result.ok && result.code !== 'cancelled';

  protected iconOf(result: GroupResult | undefined): IconName {
    if (!result) return this.run().ended() ? 'info' : 'wait';
    return result.ok ? 'check' : result.code === 'cancelled' ? 'x' : 'warn';
  }
  protected waiting(row: GroupRow): string {
    const where = row.destination ? `, ${WORDS[this.run().action].direction.toLowerCase()} ${row.destination}` : '';
    return this.run().ended() ? `Esito non noto${where}` : `In attesa dell’esito${where}`;
  }
}
