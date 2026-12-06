import { useCallback, useEffect, useRef, useState } from 'react';
import type { Forecast } from '@aiteam/shared';
import { getForecast } from '../../api/client';
import { useRunStore } from '../../store/runStore';
import { usePageVisible } from '../../usePageVisible';

const POLL_MS = 60_000;
/** Task events come in bursts (one finish touches several rows) — ask once after they settle. */
const SETTLE_MS = 800;

/**
 * When the queue is expected to be done (M55): asked every minute and again
 * whenever the task list changes. The answer is null while it is unknown or
 * when the request fails, so the status line simply shows nothing — an
 * estimate that could not be made is not displayed as "00:00".
 */
export function useForecast(): Forecast | null {
  const tasks = useRunStore((s) => s.tasks);
  const visible = usePageVisible();
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const seq = useRef(0);

  const load = useCallback(() => {
    const mine = ++seq.current;
    getForecast()
      .then((f) => {
        if (mine === seq.current) setForecast(f);
      })
      .catch(() => {
        if (mine === seq.current) setForecast(null);
      });
  }, []);

  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(load, SETTLE_MS);
    return () => clearTimeout(t);
  }, [tasks, visible, load]);

  useEffect(() => {
    if (!visible) return;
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
