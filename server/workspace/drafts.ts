import type { Drafts, SavedDraft } from '../../shared/api';

/** Finestre di cui si conserva la bozza per ogni repository, e repository in tutto: le più recenti. */
const WINDOWS = 5;
const REPOS = 200;
const MAX_TEXT = 8_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_TEXT;

function draftOf(value: unknown): SavedDraft | null {
  if (!isRecord(value) || !text(value.text) || typeof value.at !== 'number') return null;
  const { amend } = value;
  if (amend !== null && !(isRecord(amend) && typeof amend.head === 'string' && text(amend.text) && typeof amend.on === 'boolean')) return null;
  return { text: value.text, at: value.at, amend: amend === null ? null : { head: amend.head as string, text: amend.text as string, on: amend.on as boolean } };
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
