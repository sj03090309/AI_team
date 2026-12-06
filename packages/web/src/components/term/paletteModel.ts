/*
 * Matching for the ⌘K palette (M55). Pure, so the ranking can be tested
 * without a browser. Small on purpose: a few dozen items, typed by hand —
 * no index, no library.
 */

export type PaletteKind = 'task' | 'folder' | 'command';

export interface PaletteItem {
  /** Stable id: a task id, a folder path, or a command name. */
  id: string;
  kind: PaletteKind;
  /** The line the owner reads — and the text a typed query is matched against first. */
  label: string;
  /** A quieter second part (folder · state). Matched as plain text, not fuzzily. */
  hint?: string;
  /** Extra words that should find this item (the prompt, an alias). Plain-text match only. */
  keywords?: string;
}

/** Longest stretch a fuzzy match may spread over, per typed character — keeps "ab" from matching a…………b. */
const SPREAD = 3;

/** Score for one token inside one text, or null. Higher is better. */
function scoreToken(token: string, text: string, fuzzy: boolean): number | null {
  const at = text.indexOf(token);
  if (at !== -1) {
    const boundary = at === 0 || /[\s/·\-_.]/.test(text[at - 1]) ? 20 : 0;
    return 200 - Math.min(at, 100) + boundary;
  }
  if (!fuzzy || token.length < 2) return null;
  // In-order letters. Greedy from the left, which is enough for a handful of rows.
  let from = 0;
  let first = -1;
  let last = -1;
  let runs = 0;
  for (const ch of token) {
    const i = text.indexOf(ch, from);
    if (i === -1) return null;
    if (first === -1) first = i;
    if (i !== last + 1) runs += 1;
    last = i;
    from = i + 1;
  }
  const span = last - first + 1;
  if (span > token.length * SPREAD + 4) return null;
  return 100 - span - runs * 4 - Math.min(first, 40);
}

/**
 * How well `query` matches an item, or null when it does not. Every
 * space-separated word of the query has to match somewhere: in the label
 * (substring, or letters in order) or in the hint / keywords (substring).
 * Words matched in the label count double, so a title beats a stray mention.
 */
export function matchScore(query: string, item: PaletteItem): number | null {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  const label = item.label.toLowerCase();
  const rest = `${item.hint ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  let total = 0;
  for (const token of tokens) {
    const inLabel = scoreToken(token, label, true);
    const inRest = scoreToken(token, rest, false);
    const best = Math.max(inLabel !== null ? inLabel * 2 : -Infinity, inRest !== null ? inRest : -Infinity);
    if (best === -Infinity) return null;
    total += best;
  }
  // A shorter label that matches is a more exact hit than a long one.
  return total - Math.min(label.length, 200) * 0.01;
}

/**
 * The items for a query, best first. An empty query keeps the given order —
 * the caller lists commands, then folders, then recent tasks. Ties keep the
 * given order too.
 */
export function rankPalette(items: readonly PaletteItem[], query: string, limit = 30): PaletteItem[] {
  if (!query.trim()) return items.slice(0, limit);
  return items
    .map((item, index) => ({ item, index, score: matchScore(query, item) }))
    .filter((x): x is { item: PaletteItem; index: number; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((x) => x.item);
}
