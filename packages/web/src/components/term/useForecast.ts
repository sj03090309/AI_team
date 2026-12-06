import { useCallback, useEffect, useRef, useState } from 'react';
import type { Forecast, Task } from '@aiteam/shared';
import { getForecast } from '../../api/client';
import { useRunStore } from '../../store/runStore';
import { usePageVisible } from '../../usePageVisible';
import { useRefreshOnKey } from '../../useRefreshOnKey';

const POLL_MS = 60_000;
/** Task events come in bursts (one finish touches several rows) — ask once after they settle. */
const SETTLE_MS = 800;

const OPEN: ReadonlySet<Task['status']> = new Set(['pending', 'paused', 'running']);

/**
 * What the estimate is worked out from (M60), as one string: the tasks still
 * to run, how many have finished (the run times it takes the middle of), and
 * whether either engine is sleeping until a set time. Anything else that
 * happens to the task list leaves it — and the request — alone.
 */
export function forecastKey(s: {
  tasks: Task[];
  quota: { sleeping: boolean; sleepUntil: string | null; codex?: { sleeping: boolean; sleepUntil: string | null } } | null;
  resyncTick: number;
}): string {
  let open = '';
  let finished = 0;
  for (const t of s.tasks) {
    if (OPEN.has(t.status)) open += `${t.id}:${t.status}:${t.updatedAt},`;
    else if (t.status === 'completed') finished += 1;
  }
  const q = s.quota;
  const sleep = q ? `${q.sleeping}:${q.sleepUntil}:${q.codex?.sleeping}:${q.codex?.sleepUntil}` : '';
  return `${open}|${finished}|${sleep}|${s.resyncTick}`;
}

/**
 * When the queue is expected to be done (M55): asked every minute and again
 * whenever what it is worked out from changes. The answer is null while it is
 * unknown or when the request fails, so the status line simply shows nothing
 * — an estimate that could not be made is not displayed as "00:00".
 */
export function useForecast(): Forecast | null {
  const key = useRunStore(forecastKey);
  const visible = usePageVisible();
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const seq = useRef(0);
  // Counts from mount: the first answer comes from the key below, not from both.
  const lastAsked = useRef(Date.now());

  const load = useCallback(() => {
    lastAsked.current = Date.now();
    const mine = ++seq.current;
    getForecast()
      .then((f) => {
        if (mine === seq.current) setForecast(f);
      })
      .catch(() => {
        if (mine === seq.current) setForecast(null);
      });
  }, []);

  useRefreshOnKey(key, load, SETTLE_MS);

  useEffect(() => {
    if (!visible) return;
    // Back after longer than a poll: the time it shows may have drifted, ask once now.
    if (Date.now() - lastAsked.current >= POLL_MS) load();
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [visible, load]);

  useEffect(
    () => () => {
      seq.current += 1;
    },
    [],
  );

  return forecast;
}
