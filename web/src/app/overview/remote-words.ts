import type { GroupResult } from '../../../../shared/api';

/** Avanzamento che git scrive con lo stesso prefisso dei messaggi del remoto. */
const PROGRESS = /^(?:Enumerating|Counting|Compressing|Resolving|Receiving|Unpacking|Writing) |^Total \d|^Checking connectivity/;
const MAX_LINES = 8;

/**
 * Ciò che il remoto ha scritto per spiegare perché rifiuta, una riga per ogni sua riga; vuoto se non ha scritto nulla.
 * Solo quando è stato lui a rifiutare: un hook locale può imitare le stesse righe.
 */
export function remoteWords({ ok, code, output = '' }: Pick<GroupResult, 'ok' | 'code' | 'output'>): string {
  if (ok || (code !== 'rejected' && code !== 'auth')) return '';
  const said = output.split('\n').filter((line) => line.startsWith('remote: '))
    // Alcuni server colorano il testo.
    .map((line) => line.slice('remote: '.length).replace(/\x1b\[[\d;]*[A-Za-z]/g, '').trim());
  return said.filter((line) => line !== '' && !PROGRESS.test(line)).slice(0, MAX_LINES).join('\n');
}
