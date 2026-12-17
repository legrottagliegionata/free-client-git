import { Component, inject, output, signal } from '@angular/core';
import { Api } from '../core/api';
import { Busy } from '../ui/busy';
import { Icon } from '../ui/icon';

/** Pulsante che apre la finestra di sistema per scegliere una cartella. Non si vede dove il sistema non ce l'ha. */
@Component({
  selector: 'app-choose-folder',
  imports: [Busy, Icon],
  template: `@if (available()) { <button type="button" class="button" aria-label="Scegli una cartella" [appBusy]="open()" (click)="choose()"><app-icon name="folder" />Scegli…</button> }`,
  styles: `:host(:empty) { display: none; }`,
})
export class ChooseFolder {
  private readonly api = inject(Api);
  readonly chosen = output<string>();
  readonly failed = output<string>();
  protected readonly available = signal(false);
  protected readonly open = signal(false);

  constructor() {
    // Senza risposta il percorso si scrive comunque a mano.
    this.api.canChooseFolder().then((can) => this.available.set(can), () => {});
  }

  protected async choose(): Promise<void> {
    this.open.set(true);
    try {
      const folder = await this.api.chooseFolder();
      if (folder !== null) this.chosen.emit(folder);
    } catch (error) { this.failed.emit(error instanceof Error ? error.message : String(error)); } finally { this.open.set(false); }
  }
}
