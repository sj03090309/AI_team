import { useEffect, useRef, useState } from 'react';
import { bumpConcerns, useJourneyStore } from '../../../store/journeyStore';
import { useSocketStore } from '../../../store/socketStore';
import { usePageVisible } from '../../../usePageVisible';

/** While a task is going, refetch this often in case a socket event was missed (no replay on reconnect). */
export const SAFETY_REFRESH_MS = 20_000;
/** News about this task within this long, on a live socket, means nothing is being missed. */
export const RECENT_NEWS_MS = 60_000;

/**
 * Whether the backstop poll can sit this round out (M60): the socket is open
 * and this very task was heard from lately, so the socket is plainly
 * delivering. A closed socket, or a long silence, and the poll goes ahead.
 */
export function skipSafetyPoll(connected: boolean, lastNewsAt: number, now: number): boolean {
  return connected && now - lastNewsAt < RECENT_NEWS_MS;
}

/**
 * The tick an open task reads its record (run, stages, hand-offs, captures,
 * questions) again on. It moves for
 * - socket news about this task or its run — not anyone else's (M60);
 * - the tab coming back into view, always, since it may have missed news;
 * - a reconnect (runStore.resync bumps everyone);
 * - every 20 s while the task is going and the tab is in view, unless the
 *   socket is open and this task was heard from in the last minute.
 */
export function useDetailRefresh(taskId: string, runId: string | null, ongoing: boolean): number {
  const visible = usePageVisible();
  const [tick, setTick] = useState(0);
  const lastNewsAt = useRef(0);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(
    () =>
      useJourneyStore.subscribe((state, prev) => {
        if (state.refreshTick === prev.refreshTick || !bumpConcerns(state.lastBump, taskId, runId)) return;
        lastNewsAt.current = Date.now();
        // Hidden: the return to view below reads once for all of it.
        if (visibleRef.current) setTick((n) => n + 1);
      }),
    [taskId, runId],
  );

  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) setTick((n) => n + 1);
    wasVisible.current = visible;
  }, [visible]);

  useEffect(() => {
    if (!ongoing || !visible) return;
    const id = setInterval(() => {
      if (skipSafetyPoll(useSocketStore.getState().connected, lastNewsAt.current, Date.now())) return;
      setTick((n) => n + 1);
    }, SAFETY_REFRESH_MS);
    return () => clearInterval(id);
  }, [ongoing, visible]);

  return tick;
}
