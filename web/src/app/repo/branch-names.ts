import { refName } from './labels';

/** Le regole di git check-ref-format, più quelle di GitWorkspaces: alla fine decide il server, qui si avvisa mentre si scrive. */
const INVALID = /[\0-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^\/|(?:^|\/)\.|\.lock(?:\/|$)|[/.]$|^-|^@$|^HEAD$/;

/** Perché un branch nuovo non può chiamarsi così; vuoto se può. */
export function nameProblem(name: string, refs: readonly string[]): string {
  if (/\s/.test(name)) return 'Gli spazi non sono ammessi';
  if (INVALID.test(name)) return 'Il nome non è valido per git';
  for (const local of refs.filter((r) => r.startsWith('refs/heads/')).map(refName)) {
    if (local.toLowerCase() === name.toLowerCase()) return `Esiste già un branch "${local}"`;
    const [a, b] = [local.split('/'), name.split('/')];
    const at = a.findIndex((part, n) => part !== b[n]);
    // Uno dei due è l'inizio dell'altro: su disco sarebbero un file e una cartella con lo stesso nome.
    if (at < 0 || at >= b.length) return `"${name}" non può esistere insieme a "${local}": un nome non può essere anche una cartella`;
    if (a[at]!.toLowerCase() === b[at]!.toLowerCase()) return `C’è già "${local}": le cartelle in comune devono avere le stesse maiuscole`;
  }
  return '';
}
