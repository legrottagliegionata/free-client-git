import { Component, input } from '@angular/core';
import { Icon, type IconName } from './icon';

/** Verde da inviare, azzurro da ricevere, ambra modifiche, viola stash, rosso problemi, grigio neutro. */
export type Tone = 'up' | 'down' | 'mod' | 'stash' | 'bad' | 'neutral';

/** Contatore a pillola. Il colore da solo non basta: serve un'icona, e un testo accessibile qui o in ciò che lo contiene. */
@Component({
  selector: 'app-badge',
  imports: [Icon],
  template: `@if (icon(); as name) { <app-icon class="small" [name]="name" /> }<ng-content />`,
  styles: `
    :host { display: inline-flex; flex: none; align-items: center; gap: 3px; height: 18px; padding: 0 6px; border-radius: 9px; font-size: 11px; font-weight: 620; font-variant-numeric: tabular-nums; line-height: 1.4; white-space: nowrap; }
    :host(.pictured) { padding-left: 4px; }
    :host([data-tone=up]) { background: var(--up-bg); color: var(--up); }
    :host([data-tone=down]) { background: var(--down-bg); color: var(--down); }
    :host([data-tone=mod]) { background: var(--mod-bg); color: var(--mod); }
    :host([data-tone=stash]) { background: var(--stash-bg); color: var(--stash); }
    :host([data-tone=bad]) { background: var(--bad-bg); color: var(--bad); }
    :host([data-tone=neutral]) { background: var(--neutral); color: var(--muted); }
  `,
  host: { '[attr.data-tone]': 'tone()', '[class.pictured]': 'icon() !== undefined' },
})
export class Badge {
  readonly tone = input<Tone>('neutral');
  readonly icon = input<IconName>();
}
