import type { Token as PrismToken, TokenStream } from 'prismjs';
import type { DiffRow, LineRow, Token } from '../diff-rows';
import type Prism from './prism';

// Una chiamata a Prism non si può interrompere, e su certi testi il tempo cresce col quadrato della lunghezza: 8.000 caratteri di
// soli trattini in un CSS prendono 80 ms, 2.000 ne prendono 5. Si comincia con poco testo e si aumenta finché resta veloce.
/** Tempo per ogni fetta di lavoro: il resto del fotogramma serve a chi scorre. */
const SLICE_MS = 6;
/** Caratteri per chiamata: all'inizio, e al massimo. */
const FEW = 2_000;
const MANY = 16_000;
/** Sotto questo tempo la chiamata dopo può avere il doppio del testo; oltre QUICK_MS * 4 ne ha la metà. */
const QUICK_MS = 1;
/** Una riga più lunga è quasi sempre un file generato. Con questa lunghezza la riga peggiore costa meno di 5 ms. */
const MAX_LINE = 1_000;
/** Lavoro totale: oltre, il resto del file resta senza colori. 2.000.000 di caratteri di codice normale ne prendono meno di 500. */
const TOTAL_MS = 2_000;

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
 * Riempie painted un po' alla volta, senza bloccare la pagina; dopo ogni fetta avvisa. Restituisce falso se non è arrivato in
 * fondo: signal annullato, linguaggio sconosciuto o troppo lavoro. Non produce mai HTML: solo posizioni e tipi.
 */
export async function paint(rows: readonly DiffRow[], language: string, painted: Painted, sliced: () => void, signal: AbortSignal): Promise<boolean> {
  const { default: prism } = await import('./prism');
  const grammar = prism.languages[language];
  if (!grammar || signal.aborted) return false;
  let [slice, total, size] = [0, 0, FEW];
  for (const side of sidesOf(rows)) {
    let at: Place = { from: 0, lead: '' };
    while (at.from < side.length) {
      const started = performance.now();
      at = paintChunk(prism, grammar, language, side, at, size, painted);
      const spent = performance.now() - started;
      slice += spent;
      total += spent;
      if (spent < QUICK_MS) size = Math.min(MANY, size * 2); else if (spent > QUICK_MS * 4) size = Math.max(FEW / 2, size / 2);
      if (total > TOTAL_MS) { sliced(); return false; }
      if (slice < SLICE_MS) continue;
      sliced();
      await pause();
      if (signal.aborted) return false;
      slice = 0;
    }
  }
  sliced();
  return true;
}

/** Da quale riga riprendere. lead: ciò che era aperto, per esempio un commento, e che Prism deve trovare all'inizio. */
interface Place { from: number; lead: string }

// Ciò che può occupare più righe, per linguaggio. Se è aperto in fondo al testo letto, lo si chiude solo per Prism e si riapre dopo.
const COMMENT = ['/*', '*/', 'comment'] as const;
const OPENINGS: Record<string, readonly (readonly [open: string, close: string, type: string])[]> = {
  java: [COMMENT], css: [COMMENT], sql: [COMMENT], javascript: [COMMENT, ['`', '`', 'template-string']], typescript: [COMMENT, ['`', '`', 'template-string']],
  markup: [['<!--', '-->', 'comment']],
};

/** Colora circa size caratteri da at in poi, e dice da dove riprendere. */
function paintChunk(prism: typeof Prism, grammar: Prism.Grammar, language: string, side: readonly LineRow[], at: Place, size: number, painted: Painted): Place {
  let [end, length] = [at.from, 0];
  while (end < side.length && (end === at.from || length + side[end]!.text.length <= size)) {
    const { text } = side[end++]!;
    length += text.length > MAX_LINE ? 1 : text.length + 1;
  }
  const lines = side.slice(at.from, end);
  const text = lines.map((r) => (r.text.length > MAX_LINE ? '' : r.text)).join('\n');
  // Un blocco può cominciare dentro un commento aperto molto prima.
  const lead = at.lead || (at.from === 0 && insideComment(side, language) ? '/*' : '');
  const whole = lead + text;
  for (const [open, close, type] of OPENINGS[language] ?? []) {
    const last = whole.lastIndexOf(open);
    if (last < 0 || (open !== close && whole.indexOf(close, last + open.length) >= 0)) continue;
    // Può essere solo un testo che gli somiglia, dentro una stringa: lo dice Prism, se aggiungendo la fine ne trova uno che arriva lì.
    const closed = prism.tokenize(`${whole}\n${close}`, grammar);
    const final = closed.at(-1);
    if (typeof final !== 'object' || final.type !== type || !plain(final.content).endsWith(`\n${close}`)) continue;
    spread(closed, lines, lead.length, painted);
    return { from: end, lead: open };
  }
  const stream = prism.tokenize(whole, grammar);
  // Altri elementi su più righe, come un tag: se comincia qui dentro si rilegge da lì, ma una volta sola.
  const resume = end < side.length && !at.lead ? resumeAt(stream, lines.length) : lines.length;
  const done = resume > 0 ? resume : lines.length;
  spread(stream, lines.slice(0, done), lead.length, painted);
  return { from: at.from + done, lead: '' };
}

const C_LIKE = new Set(['java', 'javascript', 'typescript', 'css', 'sql']);
/** Fin dove cercare la fine di un commento cominciato prima del blocco. */
const LOOK = 300;
function insideComment(side: readonly LineRow[], language: string): boolean {
  if (!C_LIKE.has(language)) return false;
  const text = side.slice(0, LOOK).map((r) => r.text.slice(0, MAX_LINE)).join('\n');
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
