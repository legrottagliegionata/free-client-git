import type { Token as PrismToken, TokenStream } from 'prismjs';
import type { DiffRow, LineRow, Token } from '../diff-rows';
import type Prism from './prism';

/** Tempo per ogni fetta di lavoro: il resto del fotogramma serve a chi scorre. */
const SLICE_MS = 6;
/** Righe colorate per volta. Un commento o una stringa a cavallo si riprendono da dove cominciano. */
const CHUNK = 150;
/** Una riga più lunga è quasi sempre un file generato, e le espressioni di Prism ci si fermerebbero. */
const MAX_LINE = 1_000;
/** Oltre questi caratteri il diff resta senza colori. Il server tronca a 300.000: vedi le misure nel rapporto del Task 11. */
export const MAX_PAINTED = 400_000;

// Da che cosa è, secondo Prism, a uno dei pochi colori di styles.css. Ciò che manca (punteggiatura, operatori) resta del colore del testo.
const KINDS: Record<string, string> = {};
for (const [kind, types] of Object.entries({
  keyword: 'keyword boolean null important atrule rule doctype prolog module',
  name: 'function function-variable method function-name tag selector key property',
  type: 'class-name builtin annotation decorator attr-name namespace constant variable parameter unit hexcode color',
  value: 'string char number attr-value regex url template-string triple-quoted-string entity scalar datetime shebang value',
  comment: 'comment block-comment cdata',
})) for (const type of types.split(' ')) KINDS[type] = kind;

export type Painted = Map<LineRow, Token[]>;

const pause = () => new Promise<void>((ok) => { setTimeout(ok); });

/** Le righe di un lato di un blocco: quelle uguali valgono per entrambi, e prendono i colori del lato nuovo. */
function sidesOf(rows: readonly DiffRow[]): LineRow[][] {
  const sides: LineRow[][] = [];
  let [before, after]: [LineRow[], LineRow[]] = [[], []];
  const flush = () => {
    if (before.some((r) => r.kind === 'del')) sides.push(before);
    if (after.length) sides.push(after);
    [before, after] = [[], []];
  };
  for (const row of rows) {
    if (row.kind === 'hunk') { flush(); continue; }
    if (row.kind !== 'add') before.push(row);
    if (row.kind !== 'del') after.push(row);
  }
  flush();
  return sides;
}

/**
 * Riempie painted un po' alla volta, senza bloccare la pagina; dopo ogni fetta avvisa. Restituisce falso se il testo è troppo.
 * Si ferma quando signal è annullato. Non produce mai HTML: solo posizioni e tipi.
 */
export async function paint(rows: readonly DiffRow[], language: string, painted: Painted, sliced: () => void, signal: AbortSignal): Promise<boolean> {
  let size = 0;
  for (const row of rows) if (row.kind !== 'hunk') size += row.text.length;
  if (size > MAX_PAINTED) return false;
  const { default: prism } = await import('./prism');
  const grammar = prism.languages[language];
  if (!grammar || signal.aborted) return false;
  let started = performance.now();
  for (const side of sidesOf(rows)) {
    for (let from = 0; from < side.length;) {
      from = paintChunk(prism, grammar, language, side, from, painted);
      if (performance.now() - started < SLICE_MS) continue;
      sliced();
      await pause();
      if (signal.aborted) return false;
      started = performance.now();
    }
  }
  sliced();
  return true;
}

/** Colora da from in poi e dice da dove riprendere. */
function paintChunk(prism: typeof Prism, grammar: Prism.Grammar, language: string, side: readonly LineRow[], from: number, painted: Painted): number {
  for (let count = CHUNK; ; count *= 2) {
    const lines = side.slice(from, from + count);
    const end = from + count >= side.length;
    const text = lines.map((r) => (r.text.length > MAX_LINE ? '' : r.text)).join('\n');
    // Un blocco può cominciare dentro un commento aperto molto prima.
    const lead = from === 0 && insideComment(text, language) ? '/*' : '';
    const stream = prism.tokenize(lead + text, grammar);
    const resume = end ? lines.length : resumeAt(stream, lines.length);
    if (resume === 0) continue;
    spread(stream, lines.slice(0, resume), lead.length, painted);
    return from + resume;
  }
}

const C_LIKE = new Set(['java', 'javascript', 'typescript', 'css', 'sql']);
function insideComment(text: string, language: string): boolean {
  if (!C_LIKE.has(language)) return false;
  const close = text.indexOf('*/');
  if (close < 0) return false;
  const open = text.indexOf('/*');
  return open < 0 || open > close;
}

/** Riga da cui riprendere: se l'ultimo elemento occupa più righe può non essere finito, e si rilegge da dove comincia. */
function resumeAt(stream: (string | PrismToken)[], lines: number): number {
  const last = stream.at(-1);
  if (last === undefined || typeof last === 'string') return lines;
  const breaks = plain(last.content).split('\n').length - 1;
  return breaks ? lines - 1 - breaks : lines;
}

const plain = (stream: TokenStream): string => (typeof stream === 'string' ? stream : Array.isArray(stream) ? stream.map(plain).join('') : plain(stream.content));

function spread(stream: TokenStream, lines: readonly LineRow[], skip: number, painted: Painted): void {
  let line = 0;
  let column = -skip;
  let tokens: Token[] = [];
  const close = () => { const row = lines[line]; if (row && tokens.length) painted.set(row, tokens); tokens = []; line++; column = 0; };
  const walk = (part: TokenStream, kind: string): void => {
    if (line >= lines.length) return;
    if (Array.isArray(part)) { for (const one of part) walk(one, kind); return; }
    if (typeof part !== 'string') {
      const aliases = [part.alias ?? []].flat();
      const own = [part.type, ...aliases].map((type) => KINDS[type]).find((k) => k !== undefined);
      // Dentro una stringa con ${…} il codice riprende i suoi colori.
      walk(part.content, part.type === 'interpolation' ? '' : own ?? kind);
      return;
    }
    part.split('\n').forEach((piece, n) => {
      if (n) close();
      const [start, end] = [Math.max(0, column), column + piece.length];
      column = end;
      if (!kind || end <= start) return;
      const last = tokens.at(-1);
      if (last?.kind === kind && last.end === start) last.end = end; else tokens.push({ start, end, kind });
    });
  };
  walk(stream, '');
  if (line < lines.length) close();
}
