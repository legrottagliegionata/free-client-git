/** Quanti colori ci sono per le persone: i primi dei workspace, su cui il bianco si legge. Gli ultimi, grigio e rosso, farebbero pensare ad altro. */
const COLORS = 6;

export interface Person { initials: string; color: number; short: string }

const known = new Map<string, Person>();

/** Iniziali, nome breve ("G. Leone") e colore di una persona. Il colore dipende solo dal nome, quindi è lo stesso ovunque. */
export function personOf(name: string): Person {
  let person = known.get(name);
  if (person) return person;
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (word: string | undefined) => [...word ?? ''].find((c) => /[\p{L}\p{N}]/u.test(c)) ?? '';
  const last = words.length > 1 ? words.at(-1)! : undefined;
  const initials = last ? first(words[0]) + first(last) : [...words[0] ?? '?'].slice(0, 2).join('');
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) >>> 0;
  person = { initials: initials.toUpperCase() || '?', color: hash % COLORS, short: last && first(words[0]) ? `${first(words[0])}. ${last}` : name };
  known.set(name, person);
  return person;
}
