import { Component, computed, input } from '@angular/core';

// Disegni propri su una griglia di 24x24, a tratto: niente riempimenti.
const PATHS = {
  repo: 'M4 5a2 2 0 0 1 2-2h13v18H6a2 2 0 0 1-2-2zM4 17a2 2 0 0 1 2-2h13',
  worktree: 'M6 3v12a3 3 0 0 0 3 3h9M6 9h12',
  overview: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  branch: 'M6 4v11M18 9a9 9 0 0 1-9 9M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  cloud: 'M7 18a4.5 4.5 0 0 1-.5-9 6 6 0 0 1 11.5 1.5A3.8 3.8 0 0 1 17.5 18z',
  tag: 'M3 12V3h9l9 9-9 9zM7.5 7.5h.01',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  stash: 'M3 8h18v12H3zM3 8l3-4h12l3 4M9 12h6',
  warn: 'M12 3 2 20h20zM12 10v4M12 17h.01',
  sync: 'M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8M21 3v5h-5M3 21v-5h5',
  reload: 'M20 12a8 8 0 1 1-2.6-5.9L20 8.5M20 3.5v5h-5',
  wait: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5V12l3 2',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4',
  settings: 'M10.2 5.1L10.4 2.5L13.6 2.5L13.8 5.1L15.5 5.8L17.6 4.2L19.8 6.4L18.2 8.5L18.9 10.2L21.5 10.4L21.5 13.6L18.9 13.8L18.2 15.5L19.8 17.6L17.6 19.8L15.5 18.2L13.8 18.9L13.6 21.5L10.4 21.5L10.2 18.9L8.5 18.2L6.4 19.8L4.2 17.6L5.8 15.5L5.1 13.8L2.5 13.6L2.5 10.4L5.1 10.2L5.8 8.5L4.2 6.4L6.4 4.2L8.5 5.8zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM9.5 4v16',
  star: 'm12 3 2.8 5.8 6.2.9-4.5 4.4 1 6.2-5.5-2.9-5.5 2.9 1-6.2L3 9.7l6.2-.9z',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  x: 'M6 6l12 12M18 6 6 18',
  check: 'm5 12 5 5 9-10',
  open: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  expand: 'm7 10 5 5 5-5',
  left: 'm14 7-5 5 5 5',
  right: 'm10 7 5 5-5 5',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2.5 3H19a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  hide: 'M9.9 5.2A10 10 0 0 1 12 5c6 0 10 7 10 7a18 18 0 0 1-2.6 3.3M6.5 6.6A17 17 0 0 0 2 12s4 7 10 7a10 10 0 0 0 5.3-1.6M10 10a3 3 0 0 0 4.2 4.2M3 3l18 18',
  undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5M12 8h.01',
  keyboard: 'M4 6h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8',
  commit: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M3 12h5M16 12h5',
  copy: 'M9 9h11v11H9zM15 9V4H4v11h5',
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
  lock: 'M6 11h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1zM8 11V7.5a4 4 0 0 1 8 0V11',
  offline: 'M8 18H7a4.5 4.5 0 0 1-.5-9c.2-.6.5-1.2.9-1.7M10.5 5.2A6 6 0 0 1 18 10.5a3.8 3.8 0 0 1 2.2 6M12 18h2.5M3 3l18 18',
} satisfies Record<string, string>;

export type IconName = keyof typeof PATHS;

/** Icona decorativa: il significato lo dà il nome accessibile di ciò che la contiene. */
@Component({
  selector: 'app-icon',
  template: `<svg viewBox="0 0 24 24" aria-hidden="true" [class.dots]="name() === 'dots' || name() === 'grip'"><path [attr.d]="path()" /></svg>`,
  styles: `
    :host { display: inline-grid; flex: none; width: 15px; height: 15px; }
    svg { width: 100%; height: 100%; overflow: visible; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    :host(.small) { width: 12px; height: 12px; }
    :host(.small) svg { stroke-width: 2.1; }
    :host(.large) { width: 22px; height: 22px; }
    :host(.full) svg { fill: currentColor; }
    .dots { stroke-width: 3; }
  `,
})
export class Icon {
  readonly name = input.required<IconName>();
  protected readonly path = computed(() => PATHS[this.name()]);
}
