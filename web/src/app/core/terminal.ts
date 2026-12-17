const MAX_LINES = 2_000;
const MAX_LINE = 20_000;
const MAX_CHARS = 100_000;
const OMITTED = '… righe precedenti omesse\n';
// Colori, spostamenti del cursore e titolo della finestra: qui sono solo rumore.
const COMMANDS = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\^_])/g;

/** L'output di un comando come lo mostrerebbe un terminale: un avanzamento riscritto sulla stessa riga si vede una volta sola. Se ne tiene la fine. */
export class TerminalText {
  private lines: string[] = [];
  private open = '';
  private size = 0;
  private cut = false;

  add(chunk: string): void {
    const parts = chunk.split('\n');
    const rest = parts.pop()!;
    for (const part of parts) {
      const line = shown(this.open + part);
      this.lines.push(line);
      this.size += line.length + 1;
      this.open = '';
    }
    this.open = (this.open + rest).slice(-MAX_LINE);
    let from = Math.max(0, this.lines.length - MAX_LINES);
    for (let n = 0; n < from; n++) this.size -= this.lines[n]!.length + 1;
    while (this.size > MAX_CHARS && from < this.lines.length) this.size -= this.lines[from++]!.length + 1;
    if (from) { this.lines = this.lines.slice(from); this.cut = true; }
  }

  read(): string { return `${this.cut ? OMITTED : ''}${this.lines.map((l) => `${l}\n`).join('')}${shown(this.open)}`; }
}

function shown(line: string): string {
  const text = line.slice(-MAX_LINE).replace(COMMANDS, '').replace(/\r+$/, '');
  return text.slice(text.lastIndexOf('\r') + 1);
}
