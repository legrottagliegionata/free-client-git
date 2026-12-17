import type { DiffView } from '../../../../shared/api';
import { changedSpans, diffRows, partsOf, widthOf, type LineRow } from './diff-rows';
import { languageOf } from './syntax/languages';
import { paint, type Painted } from './syntax/paint';

const view = (...hunks: [string, ...string[]][]): DiffView => ({ digest: 'd', binary: false, truncated: false, hunkable: true, header: '', hunks: hunks.map(([header, ...lines]) => ({ header, lines })) });
const lines = (v: DiffView) => diffRows(v).rows.filter((r): r is LineRow => r.kind !== 'hunk');
const parts = (row: LineRow, look: string) => partsOf(row).filter((p) => p.look.split(' ').includes(look)).map((p) => p.text);

describe('righe di un diff', () => {
  it('numera le righe di prima e di dopo, un blocco alla volta', () => {
    const { rows, hunks, digits } = diffRows(view(['@@ -41,3 +41,4 @@ class Cache {', ' a', '-b', '+c', '+d', ' e'], ['@@ -120 +121 @@', '-x', '+y']));
    expect(rows[0]).toEqual({ kind: 'hunk', hunk: 0, range: '@@ -41,3 +41,4 @@', context: 'class Cache {' });
    expect(rows.filter((r): r is LineRow => r.kind !== 'hunk').map((r) => [r.kind, r.old, r.now, r.text])).toEqual([
      ['context', 41, 41, 'a'], ['del', 42, null, 'b'], ['add', null, 42, 'c'], ['add', null, 43, 'd'], ['context', 43, 44, 'e'], ['del', 120, null, 'x'], ['add', null, 121, 'y'],
    ]);
    expect([hunks, digits]).toEqual([[0, 6], 3]);
  });

  it.each([['a capo di Unicode', 'class A\u2028 -7 +9 {'], ['separatore di paragrafo', 'f\u2029()  -9 +3'], ['ritorno a capo', 'lone\rcr -5 +7'], ['caratteri di controllo', '\x1b[31m -1 +2\x85']])(
    'un contesto con %s non cambia i numeri di riga', (_, context) => {
      const { rows } = diffRows(view([`@@ -41,2 +52,2 @@ ${context}`, ' a', '+b']));
      expect(rows[0]).toEqual({ kind: 'hunk', hunk: 0, range: '@@ -41,2 +52,2 @@', context });
      expect(rows.slice(1).map((r) => r.kind !== 'hunk' && [r.old, r.now])).toEqual([[41, 52], [null, 53]]);
    });

  it('un conflitto ha due colonne di segni e nessun numero di prima inventato', () => {
    const conflict = view(['@@@ -1,3 -1,3 +1,7 @@@', '  uguale', '++<<<<<<< HEAD', ' +loro', '- nostra', '++>>>>>>> altro']);
    const rows = lines(conflict);
    expect([diffRows(conflict).added, diffRows(conflict).removed]).toEqual([3, 1]);
    expect(rows.map((r) => [r.kind, r.old, r.now, r.text])).toEqual([
      ['context', null, 1, 'uguale'], ['add', null, 2, '<<<<<<< HEAD'], ['add', null, 3, 'loro'], ['del', null, null, 'nostra'], ['add', null, 4, '>>>>>>> altro'],
    ]);
  });

  it('evidenzia solo la parte cambiata della riga abbinata', () => {
    const [gone, added] = lines(view(['@@ -1 +1 @@', '-  return shared.compute(key, loader);', '+  return cache().compute(key, loaders);']));
    expect([parts(gone!, 'changed'), parts(added!, 'changed')]).toEqual([['shared', 'loader'], ['cache()', 'loaders']]);
    expect(partsOf(added!).map((p) => p.text).join('')).toBe(added!.text);
  });

  it('con più righe aggiunte che tolte abbina quella che le somiglia, e due righe diverse non si evidenziano', () => {
    const rows = lines(view(['@@ -1 +1,3 @@', '-return shared.get(key);', '+var tx = Context.current();', '+return tx.get(key);', '+}']));
    expect(rows[0]!.pair).toBe(rows[2]);
    const [a, b] = lines(view(['@@ -1 +1 @@', '-import java.util.List;', '+public final class Cache {']));
    expect([changedSpans(a!), changedSpans(b!)]).toEqual([[], []]);
  });

  it('si vedono gli spazi in fondo, la fine del file senza a capo e il cambio di fine riga', () => {
    const rows = lines(view(['@@ -1,3 +1,3 @@', '-uno', '+uno \t', ' due  ', '-tre', '\\ No newline at end of file', '+tre']));
    expect(rows.map((r) => [parts(r, 'blank'), r.ending])).toEqual([[[], null], [[' \t'], null], [[], null], [[], 'senza a capo finale'], [[], null]]);
    const [crlf, lf] = lines(view(['@@ -1 +1 @@', '-uguale\r', '+uguale']));
    expect([crlf!.ending, lf!.ending, partsOf(crlf!).map((p) => p.text).join('')]).toEqual(['CR LF', 'LF', 'uguale']);
    // Se la fine manca prima e dopo, non è cambiata.
    expect(lines(view(['@@ -1,2 +1,2 @@', '-a', '+b', ' fine', '\\ No newline at end of file'])).at(-1)!.ending).toBeNull();
  });

  it('la larghezza conta tabulazioni a 4 e caratteri larghi', () => {
    expect([widthOf('abc'), widthOf('\ta'), widthOf('ab\tc'), widthOf('\t\t'), widthOf('è日本'), widthOf('😀')]).toEqual([3, 5, 5, 8, 5, 2]);
    expect(diffRows(view(['@@ -1 +1 @@', '+\tx', '+abcdefgh'])).columns).toBe(8);
  });

  it('una riga enorme si accorcia e lo dice', () => {
    const [row] = lines(view(['@@ -0,0 +1 @@', `+${'x'.repeat(10_050)}`]));
    expect(partsOf(row!).at(-1)).toEqual({ text: ' … altri 50 caratteri', look: 'cut' });
  });
});

describe('colori della sintassi', () => {
  const tokens = async (path: string, v: DiffView) => {
    const { rows } = diffRows(v);
    const painted: Painted = new Map();
    const done = await paint(rows, languageOf(path)!, painted, () => {}, new AbortController().signal);
    const found = (rows.filter((r) => r.kind !== 'hunk') as LineRow[]).map((row) => (painted.get(row) ?? []).map((t) => `${t.kind}:${row.text.slice(t.start, t.end)}`));
    return { done, found };
  };

  it('riconosce il linguaggio dall\'estensione', () => {
    expect(['src/A.java', 'a.component.ts', 'x.HTML', 'pom.xml', 'a.yml', 'run.sh', 'app.properties', 'Dockerfile', 'a.bin', 'cartella.ts/file'].map(languageOf))
      .toEqual(['java', 'typescript', 'markup', 'markup', 'yaml', 'bash', 'properties', null, null, null]);
  });

  it('colora i due lati separatamente, senza confondere le righe', async () => {
    const { found } = await tokens('A.java', view(['@@ -1,3 +1,3 @@', ' class A {', '-  String a = "uno', '+  int b = 12; // nota', ' }']));
    expect(found[0]).toEqual(['keyword:class', 'type:A']);
    expect(found[2]).toEqual(['keyword:int', 'value:12', 'comment:// nota']);
    expect(found[3]).toEqual([]);
  });

  it.each([
    ['a.ts', 'const x = `uno ${due(3)}`;', ['keyword:const', 'value:`uno', 'name:due', 'value:3', 'value:`']],
    ['a.json', '{ "nome": true }', ['name:"nome"', 'keyword:true']],
    ['a.sql', 'select nome from utenti where id = 1', ['keyword:select', 'keyword:from', 'keyword:where', 'value:1']],
    ['a.css', '.card { color: red }', ['name:.card', 'name:color']],
    ['a.html', '<p class="x">ciao</p>', ['name:<p', 'type:class', 'value:="x"', 'name:>', 'name:</p>']],
    ['a.yaml', 'porta: 80', ['name:porta', 'value:80']],
  ])('%s', async (path, text, expected) => {
    expect((await tokens(path, view(['@@ -0,0 +1 @@', `+${text}`]))).found[0]!.map((t) => t.trim())).toEqual(expected);
  });

  it('un blocco che comincia dentro un commento lo riconosce', async () => {
    const { found } = await tokens('A.java', view(['@@ -5,3 +5,3 @@', '  * return il valore', '  */', ' return 1;']));
    expect(found).toEqual([['comment: * return il valore'], ['comment: */'], ['keyword:return', 'value:1']]);
  });

  it.each([
    ['A.java', '/*', '*/'], ['a.css', '/*', '*/'], ['a.sql', '/*', '*/'], ['a.html', '<!--', '-->'], ['a.ts', '/*', '*/'],
  ])('%s: un commento lunghissimo resta un commento fino a dove si chiude, anche se comincia in fondo a una fetta', async (path, open, close) => {
    for (const before of [0, 140, 149, 150, 151]) {
      const text = [...Array.from({ length: before }, () => 'x'), open, ...Array.from({ length: 900 }, (_, n) => `class riga ${n} "a" 12`), close, '12'];
      const { found } = await tokens(path, view(['@@ -0,0 +1 @@', ...text.map((l) => `+${l}`)]));
      expect(found.slice(before, before + 902).findIndex((t) => t.length !== 1 || !t[0]!.startsWith('comment:')), `${before} righe prima`).toBe(-1);
      expect(found.at(-1)!.some((t) => t.startsWith('comment:'))).toBe(false);
    }
  });

  it('un percorso con /** o un apice rovescio in un commento non aprono nulla', async () => {
    const { found } = await tokens('a.ts', view(['@@ -0,0 +1 @@', ...["const a = 'src/**/*.ts';", '// un ` solo', ...Array.from({ length: 400 }, () => 'return 1;')].map((l) => `+${l}`)]));
    expect(found.slice(2).every((t) => t.join() === 'keyword:return,value:1')).toBe(true);
  });

  it('Prism non riceve mai molto testo in una volta, perché non si può interrompere', async () => {
    const prism = (await import('./syntax/prism')).default;
    const sizes: number[] = [];
    const { tokenize } = prism;
    const spy = vi.spyOn(prism, 'tokenize').mockImplementation((text, grammar) => { sizes.push(text.length); return tokenize(text, grammar); });
    const big = (line: string, count: number) => view([`@@ -0,0 +1,${count} @@`, ...Array.from({ length: count }, () => `+${line}`)]);
    for (const [path, v] of [['a.yml', big('a'.repeat(990), 280)], ['a.properties', big(' '.repeat(990), 280)], ['a.ts', view(['@@ -0,0 +1 @@', '+const x = `', ...Array.from({ length: 7000 }, (_, n) => `+  foo(${n}, "a b c", bar);`)])]] as const) await tokens(path, v);
    spy.mockRestore();
    expect(sizes.length).toBeGreaterThan(20);
    expect(Math.max(...sizes)).toBeLessThan(20_000);
  });

  it('un commento a cavallo di due fette resta un commento', async () => {
    const comment = ['/*', ...Array.from({ length: 400 }, () => 'return 1;'), '*/', 'return 2;'];
    const { found } = await tokens('A.java', view(['@@ -0,0 +1,403 @@', ...comment.map((l) => `+${l}`)]));
    expect(found.slice(0, -1).every((t) => t.length === 1 && t[0]!.startsWith('comment:'))).toBe(true);
    expect(found.at(-1)).toEqual(['keyword:return', 'value:2']);
  });

  it('le righe lunghissime restano senza colori, e un file che costa troppo si ferma a metà', async () => {
    const long = await tokens('a.js', view(['@@ -0,0 +1,2 @@', `+return ${'x'.repeat(2000)}`, '+return 1']));
    expect(long.found.map((t) => t.length)).toEqual([0, 2]);
    // Ogni chiamata a Prism sembra costare mezzo secondo.
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += 500));
    const slow = await tokens('a.js', view(['@@ -0,0 +1,2000 @@', ...Array.from({ length: 2000 }, () => `+return ${'x'.repeat(50)}`)]));
    clock.mockRestore();
    expect([slow.done, slow.found[0]!.length > 0, slow.found.at(-1)]).toEqual([false, true, []]);
  });

  it('se nel frattempo si è passati ad altro si ferma', async () => {
    const stop = new AbortController();
    const painted: Painted = new Map();
    const { rows } = diffRows(view(['@@ -0,0 +1 @@', '+return 1;']));
    const work = paint(rows, 'java', painted, () => {}, stop.signal);
    stop.abort();
    expect([await work, painted.size]).toEqual([false, 0]);
  });
});
