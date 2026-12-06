import { useEffect, useState } from 'react';
import { getSchedules } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { useScheduleTick } from '../../schedules/scheduleTick';

/** Events arrive in bursts; one look after they settle is enough. */
const SETTLE_MS = 600;
const NONE: ReadonlySet<string> = new Set();

/**
 * Ids of the tasks a saved 예약 put in the queue — a task row carries no mark
 * of where it came from, but each schedule remembers the last task it made.
 * Asked only while something is waiting (that is the only place the list says
 * "예약"), and again when the waiting set or the schedules change. A failed
 * request keeps the last answer: the row then just shows its folder.
 */
export function useScheduledTaskIds(): ReadonlySet<string> {
  const pendingKey = useRunStore((s) =>
    s.tasks
      .filter((t) => t.status === 'pending')
      .map((t) => t.id)
      .join(','),
  );
  const scheduleTick = useScheduleTick((s) => s.tick);
  const [ids, setIds] = useState<ReadonlySet<string>>(NONE);

  useEffect(() => {
    if (!pendingKey) {
      setIds(NONE);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      getSchedules()
        .then((items) => {
          if (!cancelled) setIds(new Set(items.flatMap((s) => (s.lastTaskId ? [s.lastTaskId] : []))));
        })
        .catch(() => {});
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pendingKey, scheduleTick]);

  return ids;
}
