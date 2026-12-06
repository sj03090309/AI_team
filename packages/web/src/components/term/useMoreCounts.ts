import { useEffect, useState } from 'react';
import { getBacklog, getLessons, getSchedules, getTrends } from '../../api/client';
import { useScheduleTick } from '../schedules/scheduleTick';
import { useRunStore } from '../../store/runStore';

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
 * The numbers beside 할 일 제안 / 팀이 배운 것 / 요즘 흐름 공부 on the 더 보기
 * line. Each is the length of the list its panel shows, read from the same
 * endpoint; if a request fails that item simply has no number.
 */
export function useMoreCounts(): MoreCounts {
  const tasks = useRunStore((s) => s.tasks);
  const backlogTick = useRunStore((s) => s.backlogTick);
  const studyTick = useRunStore((s) => s.studyTick);
  const scheduleTick = useScheduleTick((s) => s.tick);
  const [counts, setCounts] = useState<MoreCounts>({ backlog: null, lessons: null, study: null, schedules: null });

  useEffect(() => {
    let cancelled = false;
    const set = (patch: Partial<MoreCounts>) => {
      if (!cancelled) setCounts((prev) => ({ ...prev, ...patch }));
    };
    const timer = setTimeout(() => {
      getBacklog()
        .then((items) => set({ backlog: items.length }))
        .catch(() => set({ backlog: null }));
      getLessons()
        .then((items) => set({ lessons: items.length }))
        .catch(() => set({ lessons: null }));
      getTrends()
        .then((roles) => set({ study: roles.reduce((n, r) => n + r.notes.length, 0) }))
        .catch(() => set({ study: null }));
      getSchedules()
        .then((items) => set({ schedules: items.filter((s) => s.enabled).length }))
        .catch(() => set({ schedules: null }));
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [tasks, backlogTick, studyTick, scheduleTick]);

  return counts;
}
