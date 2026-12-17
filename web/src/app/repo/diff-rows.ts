import type { DiffView } from '../../../../shared/api';

export interface HunkRow { kind: 'hunk'; hunk: number; range: string; context: string }
export interface LineRow {
  kind: 'context' | 'add' | 'del';
  hunk: number;
  old: number | null; now: number | null;       // numero di riga prima e dopo
  text: string;
  ending: string | null;                        // fine riga da segnalare, perché è ciò che è cambiato
  partial: boolean;                             // l'ultima riga di un diff tagliato: può non essere intera
  pair: LineRow | null;                         // la riga tolta, o aggiunta, che sta al posto di questa
}
export type DiffRow = HunkRow | LineRow;
export interface DiffRows {
  rows: readonly DiffRow[];
  /** Posizioni delle intestazioni dei blocchi dentro rows, in ordine. */
  hunks: readonly number[];
  /** Caratteri della riga più lunga, contando le tabulazioni e i caratteri larghi. */
  columns: number;
  /** Cifre del numero di riga più alto. */
  digits: number;
  added: number; removed: number;
}

export const TAB = 4;
/** Oltre questa lunghezza una riga si mostra accorciata: di solito è un file generato, e il browser si fermerebbe. */
export const MAX_LINE = 10_000;

/** Larghezza in caratteri: una tabulazione arriva alla colonna multipla di TAB, ideogrammi ed emoji ne occupano due. */
export function widthOf(text: string): number {
  if (/^[\x20-\x7e]*$/.test(text)) return text.length;
  let width = 0;
  for (const c of text) width += c === '\t' ? TAB - (width % TAB) : /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿＀-｠\u{1f000}-\u{3fffd}]/u.test(c) ? 2 : 1;
  return width;
}

const NO_END = 'senza a capo finale';
/** Caratteri che occupa, al massimo, una nota in fondo a una riga. */
const NOTE = 24;

export function diffRows(view: DiffView): DiffRows {
  const rows: DiffRow[] = [];
  const hunks: number[] = [];
  let columns = 0;
  let highest = 1;
  const count = { add: 0, del: 0, context: 0 };
  view.hunks.forEach((hunk, n) => {
    // Un conflitto ha una colonna di segni per ogni lato e intestazioni con più @: i numeri di prima non sarebbero di un file solo.
    const sides = Math.max(1, (/^@+/.exec(hunk.header)?.[0].length ?? 2) - 1);
    const [, range = hunk.header, context = ''] = /^(@@+ [^]*? @@+) ?([^]*)$/.exec(hunk.header) ?? [];
    const starts = [...range.matchAll(/[-+](\d+)/g)].map((m) => Number(m[1]));
    let [old, now] = [starts[0] ?? 1, starts.at(-1) ?? 1];
    hunks.push(rows.length);
    rows.push({ kind: 'hunk', hunk: n, range, context });
    const start = rows.length;
    for (const line of hunk.lines) {
      if (line.startsWith('\\')) {
        const last = rows.at(-1)!;
        if (last.kind === 'add' || last.kind === 'del') { last.ending = NO_END; columns = Math.max(columns, widthOf(last.text) + NOTE); }
        continue;
      }
      const signs = line.slice(0, sides);
      const kind = signs.includes('-') ? 'del' : signs.includes('+') ? 'add' : 'context';
      const text = line.slice(sides);
      count[kind]++;
      rows.push({ kind, hunk: n, old: kind === 'add' || sides > 1 ? null : old, now: kind === 'del' ? null : now, text, ending: null, partial: false, pair: null });
      if (kind !== 'add') old++;
      if (kind !== 'del') now++;
      columns = Math.max(columns, text.length > MAX_LINE ? MAX_LINE + NOTE + 10 : widthOf(text));
    }
    highest = Math.max(highest, old, now);
    const last = rows.at(-1)!;
    if (view.truncated && n === view.hunks.length - 1 && last.kind !== 'hunk') last.partial = true;
    if (sides === 1) pairUp(rows as LineRow[], start);
  });
  return { rows, hunks, columns, digits: String(highest).length, added: count.add, removed: count.del };
}

/** Oltre questi confronti le righe si abbinano solo se quelle tolte e aggiunte sono altrettante. */
const MAX_PAIRING = 4_000;
const ALIKE = 0.5;

/** In ogni gruppo di righe tolte seguite da righe aggiunte abbina quelle che sono la stessa riga cambiata. */
function pairUp(rows: LineRow[], start: number): void {
  for (let at = start; at < rows.length;) {
    const from = at;
    while (rows[at]?.kind === 'del') at++;
    const middle = at;
    while (rows[at]?.kind === 'add') at++;
    if (at === from) { at++; continue; }
    const [gone, added] = [rows.slice(from, middle), rows.slice(middle, at)];
    if (!gone.length || !added.length) continue;
    if (gone.length === added.length) gone.forEach((row, n) => join(row, added[n]!));
    else if (gone.length * added.length <= MAX_PAIRING) {
      let next = 0;
      for (const row of gone) {
        let [best, score] = [-1, ALIKE];
        for (let n = next; n < added.length; n++) {
          const alike = likeness(row.text, added[n]!.text);
          if (alike > score) [best, score] = [n, alike];
        }
        if (best >= 0) { join(row, added[best]!); next = best + 1; }
      }
    }
  }
}

function join(gone: LineRow, added: LineRow): void {
  gone.pair = added;
  added.pair = gone;
  const [before, after] = [gone.text.endsWith('\r'), added.text.endsWith('\r')];
  if (before !== after) { gone.ending ??= before ? 'CR LF' : 'LF'; added.ending ??= after ? 'CR LF' : 'LF'; }
}

/** Da 0 a 1: quanto è lunga la parte uguale all'inizio e alla fine, senza contare i rientri. */
function likeness(a: string, b: string): number {
  const [x, y] = [a.trim(), b.trim()];
  const most = Math.max(x.length, y.length);
  if (!most) return 0;
  const [head, tail] = sameEnds(x, y);
  return (head + tail) / most;
}

function sameEnds(a: ArrayLike<string>, b: ArrayLike<string>): [number, number] {
  const least = Math.min(a.length, b.length);
  let head = 0;
  while (head < least && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < least - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return [head, tail];
}

export type Span = readonly [start: number, end: number];
/** Oltre questi confronti si evidenzia tutto ciò che sta tra l'inizio e la fine uguali. */
const MAX_COMPARE = 40_000;
/** Se in comune c'è meno di così sono due righe diverse: evidenziarle quasi per intero non aiuta. */
const COMMON = 0.35;
const changes = new WeakMap<LineRow, readonly Span[]>();

/** Le parti di una riga che sono cambiate rispetto a quella abbinata. Si calcolano solo per le righe che si vedono. */
export function changedSpans(row: LineRow): readonly Span[] {
  const { pair } = row;
  if (!pair || row.text === pair.text || row.text.length > MAX_LINE || pair.text.length > MAX_LINE) return [];
  if (!changes.has(row)) {
    const [mine, theirs] = compare(row.text, pair.text);
    changes.set(row, mine);
    changes.set(pair, theirs);
  }
  return changes.get(row)!;
}

const words = (text: string) => text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];

function compare(a: string, b: string): [Span[], Span[]] {
  const [x, y] = [words(a), words(b)];
  const [head, tail] = sameEnds(x, y);
  const [midX, midY] = [x.slice(head, x.length - tail), y.slice(head, y.length - tail)];
  const keep = midX.length * midY.length <= MAX_COMPARE ? common(midX, midY) : { x: new Set<number>(), y: new Set<number>() };
  const spans = (all: string[], kept: Set<number>) => {
    const found: [number, number][] = [];
    let [at, same, whole] = [0, 0, 0];
    all.forEach((word, n) => {
      const solid = word.trim().length;
      const changed = n >= head && n < all.length - tail && !kept.has(n - head);
      whole += solid;
      if (!changed) same += solid;
      else if (found.at(-1)?.[1] === at) found.at(-1)![1] = at + word.length;
      else found.push([at, at + word.length]);
      at += word.length;
    });
    return { found, share: whole ? same / whole : 1 };
  };
  const [mine, theirs] = [spans(x, keep.x), spans(y, keep.y)];
  return Math.max(mine.share, theirs.share) < COMMON ? [[], []] : [mine.found, theirs.found];
}

/** Sottosequenza comune più lunga: gli indici che restano uguali nelle due liste. */
function common(x: string[], y: string[]): { x: Set<number>; y: Set<number> } {
  const wide = y.length + 1;
  const best = new Uint16Array((x.length + 1) * wide);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      best[i * wide + j] = x[i] === y[j] ? best[(i + 1) * wide + j + 1]! + 1 : Math.max(best[(i + 1) * wide + j]!, best[i * wide + j + 1]!);
    }
  }
  const found = { x: new Set<number>(), y: new Set<number>() };
  for (let i = 0, j = 0; i < x.length && j < y.length;) {
    if (x[i] === y[j]) { found.x.add(i++); found.y.add(j++); }
    else if (best[(i + 1) * wide + j]! >= best[i * wide + j + 1]!) i++;
    else j++;
  }
  return found;
}

export interface Token { start: number; end: number; kind: string }
/** Un pezzo di riga da mostrare con le stesse classi. */
export interface Part { text: string; look: string }

/** Divide una riga in pezzi: colori della sintassi, parte cambiata e spazi in fondo si sovrappongono. */
export function partsOf(row: LineRow, tokens: readonly Token[] = []): Part[] {
  const cut = row.text.length > MAX_LINE;
  const text = cut ? row.text.slice(0, MAX_LINE) : row.text.replace(/\r$/, '');
  const changed = changedSpans(row);
  const blank = row.kind === 'context' || cut ? text.length : text.length - /[ \t]*$/.exec(text)![0].length;
  const parts: Part[] = [];
  const edges = new Set([0, text.length, blank, ...changed.flat(), ...tokens.flatMap((t) => [t.start, t.end])]);
  const sorted = [...edges].filter((at) => at <= text.length).sort((a, b) => a - b);
  let token = 0;
  for (let n = 0; n + 1 < sorted.length; n++) {
    const [start, end] = [sorted[n]!, sorted[n + 1]!];
    while (token < tokens.length && tokens[token]!.end <= start) token++;
    const inside = tokens[token];
    const look = [
      inside && inside.start <= start ? inside.kind : '',
      changed.some(([from, to]) => from <= start && end <= to) ? 'changed' : '',
      start >= blank ? 'blank' : '',
    ].filter(Boolean).join(' ');
    const last = parts.at(-1);
    if (last?.look === look) last.text += text.slice(start, end);
    else parts.push({ text: text.slice(start, end), look });
  }
  if (cut) parts.push({ text: row.partial ? ' … la riga continua' : ` … altri ${row.text.length - MAX_LINE} caratteri`, look: 'cut' });
  return parts;
}
