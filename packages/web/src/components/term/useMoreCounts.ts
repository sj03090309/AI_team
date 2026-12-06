import { useEffect, useState } from 'react';
import { getSchedules } from '../../api/client';
import { useScheduleTick } from '../schedules/scheduleTick';
import { useRunStore } from '../../store/runStore';
import { useRefreshOnKey } from '../../useRefreshOnKey';
import { ensureMoreCounts, useMoreCountsStore } from './moreCountsStore';

/** A count the line can print, or null — "not known" prints nothing rather than 0. */
export interface MoreCounts {
  backlog: number | null;
  lessons: number | null;
  study: number | null;
  /** Switched-on schedules (M56-⑧). */
  schedules: number | null;
}

/** Events arrive in bursts; one look after they settle is enough. */
const SETTLE_MS = 600;

/**
 * What the first three numbers move with (M60): a suggestion filed (by the
 * scout or the health check) or taken into the queue, a run finishing (its
 * lessons and suggestions), a study, and a socket reconnect that may have
 * swallowed any of those. A stage starting or a task changing hands is not
 * on the list, so it no longer reads anything.
 */
function countsKey(s: {
  backlogTick: number;
  studyTick: number;
  queuedTick: number;
  finishedTick: number;
  resyncTick: number;
}): string {
  return `${s.backlogTick}|${s.studyTick}|${s.queuedTick}|${s.finishedTick}|${s.resyncTick}`;
}

/**
 * The numbers beside 할 일 제안 / 팀이 배운 것 / 요즘 흐름 공부 on the 더 보기
 * line. Since M60 they come from one small request (GET /api/counts), held
 * once for every place that shows them, and read only while the tab is in
 * view; if that request fails the items simply have no number.
 */
export function useMoreCounts(): MoreCounts {
  const key = useRunStore(countsKey);
  useRefreshOnKey(key, () => ensureMoreCounts(key), SETTLE_MS);
  const counts = useMoreCountsStore((s) => s.counts);

  // Schedules keep their own request, as before (M56-⑧).
  const tasks = useRunStore((s) => s.tasks);
  const scheduleTick = useScheduleTick((s) => s.tick);
  const [schedules, setSchedules] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      getSchedules()
        .then((items) => {
          if (!cancelled) setSchedules(items.filter((s) => s.enabled).length);
        })
        .catch(() => {
          if (!cancelled) setSchedules(null);
        });
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tasks, scheduleTick]);

  return { ...counts, schedules };
}
