import type { Drafts, SavedDraft } from '../../shared/api';

/** Finestre di cui si conserva la bozza per ogni repository, e repository in tutto: le più recenti. */
const WINDOWS = 5;
const REPOS = 200;
const MAX_TEXT = 8_000;
const MAX_BRANCH = 1_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT;

function draftOf(value: unknown): SavedDraft | null {
  if (!isRecord(value) || !text(value.text) || typeof value.at !== 'number') return null;
  const { amend } = value;
  if (amend !== null && !(isRecord(amend) && typeof amend.head === 'string' && text(amend.text) && typeof amend.on === 'boolean')) return null;
  const begun = (branch: unknown) => (branch === null || (typeof branch === 'string' && branch.length <= MAX_BRANCH) ? { branch } : {});
  return { text: value.text, at: value.at, ...begun(value.branch), amend: amend === null ? null : { head: amend.head as string, text: amend.text as string, on: amend.on as boolean, ...begun(amend.branch) } };
}

const newest = (drafts: Record<string, SavedDraft>) => Math.max(...Object.values(drafts).map((d) => d.at));

/**
 * Unisce le bozze mandate da una finestra a quelle salvate, una per repository e per finestra. { gone } toglie una bozza, ma solo
 * se è ancora quella di quell'istante: nel frattempo la finestra a cui appartiene può averla riscritta.
 */
export function mergeDrafts(saved: unknown, change: Record<string, unknown>): Drafts {
  const all = new Map(Object.entries(isRecord(saved) ? saved as Drafts : {}));
  for (const [repo, windows] of Object.entries(change)) {
    if (!isRecord(windows)) continue;
    const drafts = new Map(Object.entries(all.get(repo) ?? {}));
    for (const [name, value] of Object.entries(windows)) {
      const draft = draftOf(value);
      if (draft) drafts.set(name, draft);
      else if (isRecord(value) && drafts.get(name)?.at === value.gone) drafts.delete(name);
    }
    const kept = [...drafts].sort((a, b) => b[1].at - a[1].at).slice(0, WINDOWS);
    if (kept.length) all.set(repo, Object.fromEntries(kept)); else all.delete(repo);
  }
  return Object.fromEntries([...all].sort((a, b) => newest(b[1]) - newest(a[1])).slice(0, REPOS));
}

/** Le bozze senza quelle di un commit riuscito: la finestra che lo ha chiesto può essersi chiusa prima di saperlo. */
export function committedDrafts(saved: unknown, repo: string, message: string, amend: boolean): Drafts {
  const { [repo]: windows, ...others } = isRecord(saved) ? saved as Drafts : {};
  // Di un messaggio molto lungo la bozza ha solo l'inizio.
  const same = (text: string | undefined) => text === message || (text !== undefined && text.length >= MAX_TEXT - 1 && message.startsWith(text));
  const kept = Object.entries(windows ?? {}).flatMap(([name, draft]): [string, SavedDraft][] => {
    const next = amend ? (same(draft.amend?.text) ? { ...draft, amend: null } : draft) : same(draft.text) ? { ...draft, text: '' } : draft;
    return next.text.trim() === '' && next.amend === null ? [] : [[name, next]];
  });
  return kept.length ? { ...others, [repo]: Object.fromEntries(kept) } : others;
}
