import { create } from 'zustand';
import { getMoreCounts, type MoreCountsReply } from '../../api/client';

/**
 * The 더 보기 numbers, held once for the whole screen (M60).
 *
 * The nav and the open page both show them, and each used to download four
 * whole lists on its own to count them. Now there is one copy here and one
 * small request: whoever asks for a `key` that is already loaded or on its
 * way gets nothing new, so two places asking at once cost one request.
 * `key` names what the numbers were read after (see useMoreCounts); a new key
 * means "something that changes them happened, read again".
 */
const EMPTY: MoreCountsReply = { backlog: null, lessons: null, study: null };

export const useMoreCountsStore = create<{ counts: MoreCountsReply }>(() => ({ counts: EMPTY }));

let loadedKey: string | null = null;
let inFlightKey: string | null = null;
let wantedKey: string | null = null;
/** Bumped by invalidate: an answer to a request sent before that is already old. */
let generation = 0;

function start(key: string): void {
  inFlightKey = key;
  const sentAt = generation;
  const settle = (counts: MoreCountsReply) => {
    useMoreCountsStore.setState({ counts });
    loadedKey = sentAt === generation ? key : null;
  };
  getMoreCounts()
    // A request that failed shows no numbers rather than stale or zero ones.
    .then(settle, () => settle(EMPTY))
    .finally(() => {
      inFlightKey = null;
      // Something changed while this one was out — read once more, for the latest.
      if (wantedKey !== null && wantedKey !== loadedKey) start(wantedKey);
    });
}

/** Makes sure the numbers were read after `key`; a no-op when they are, or are being. */
export function ensureMoreCounts(key: string): void {
  wantedKey = key;
  if (key === loadedKey || key === inFlightKey) return;
  if (inFlightKey !== null) return; // picked up when the request out now lands
  start(key);
}

/** The owner changed one of the lists by hand: read the numbers again now. */
export function invalidateMoreCounts(): void {
  generation += 1;
  loadedKey = null;
  // With a request out, its landing sees the new generation and reads again.
  if (wantedKey !== null && inFlightKey === null) start(wantedKey);
}

/** Tests only: forget everything. */
export function resetMoreCountsForTests(): void {
  loadedKey = null;
  inFlightKey = null;
  wantedKey = null;
  generation += 1;
  useMoreCountsStore.setState({ counts: EMPTY });
}
