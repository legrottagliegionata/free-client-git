import { readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonReporter } from 'vitest/node';

const FOLDER = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-reports');
const KEPT = 60;

/** Ogni giro lascia un rapporto in test-reports, fuori da git: di un test che fallisce una volta ogni tanto restano così il nome e l'errore. */
export default class Report extends JsonReporter {
  constructor({ suite = 'server' }: { suite?: string } = {}) {
    // L'ora locale, perché il nome si cerca a occhio; il processo, perché due giri possono cominciare insieme.
    const now = new Date();
    const time = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-');
    super({ outputFile: join(FOLDER, `${time}-${process.pid}-${suite}.json`) });
  }

  override async onTestRunEnd(...run: Parameters<JsonReporter['onTestRunEnd']>): Promise<void> {
    await super.onTestRunEnd(...run);
    const names = readdirSync(FOLDER).filter((name) => name.endsWith('.json')).sort();
    for (const name of names.slice(0, -KEPT)) rmSync(join(FOLDER, name), { force: true });
  }
}
