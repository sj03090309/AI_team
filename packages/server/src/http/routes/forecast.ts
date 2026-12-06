import type { FastifyInstance } from 'fastify';
import type { Forecast, TaskEngine } from '@aiteam/shared';
import { config } from '../../config.js';
import { listRecentCompletedRunDurationsMs, remainingWork } from '../../db/forecast.js';
import { getQuotaState } from '../../db/quota.js';

export interface ForecastInput {
  /** Tasks still to run (pending + paused + running). */
  remainingTasks: number;
  /** Wall-clock ms of the latest completed runs (any order). */
  runDurationsMs: number[];
  /** How many tasks can go at once. */
  concurrency: number;
  now: Date;
  /** When the queue wakes from a usage-limit sleep, if it is asleep. */
  sleepUntil: string | null;
}

const MAX_DATE_MS = 8.64e15;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * When will the queue be empty? A plain guess, said as one: the middle run
 * time of recent finished runs, times what is left, split across the tasks
 * that can go at once. Pure — everything it depends on is in `input`.
 *
 * - No history or nothing left: no time (`etaAt` null), and `basis` says why.
 * - Counting starts at the later of now and the wake-up time of a usage-limit
 *   sleep that is under way. Sleeps that have not happened yet are not
 *   guessed at, and `basis` says so.
 * - Never less than one typical run: three tasks left on two lanes is not
 *   1.5 runs' worth of time, and one task left is a whole run.
 */
export function computeForecast(input: ForecastInput): Forecast {
  const remainingTasks = Number.isFinite(input.remainingTasks) ? Math.max(0, Math.floor(input.remainingTasks)) : 0;
  const durations = input.runDurationsMs.filter((ms) => Number.isFinite(ms) && ms > 0);
  const sampleSize = durations.length;
  // At least a minute: a median under 30 seconds would otherwise promise "done now".
  const typicalRunMinutes = sampleSize > 0 ? Math.max(1, Math.round(median(durations) / 60_000)) : null;

  if (remainingTasks === 0) {
    return { remainingTasks, typicalRunMinutes, sampleSize, etaAt: null, basis: '남은 작업이 없어요' };
  }
  if (typicalRunMinutes === null) {
    return {
      remainingTasks,
      typicalRunMinutes,
      sampleSize,
      etaAt: null,
      basis: '끝난 작업이 아직 없어서 어림할 수 없어요',
    };
  }

  const nowMs = input.now.getTime();
  const wakeMs = input.sleepUntil ? Date.parse(input.sleepUntil) : NaN;
  const sleeping = Number.isFinite(wakeMs) && wakeMs > nowMs;
  const startMs = sleeping ? wakeMs : nowMs;
  const lanes = Number.isFinite(input.concurrency) ? Math.max(1, Math.floor(input.concurrency)) : 1;
  const minutes = Math.max(typicalRunMinutes, (remainingTasks * typicalRunMinutes) / lanes);
  const etaMs = startMs + minutes * 60_000;

  const base = `최근 끝난 ${sampleSize}개 작업의 중간값(${typicalRunMinutes}분)으로 어림했어요`;
  const basis = sleeping
    ? `${base} — 지금 사용 한도로 쉬고 있어서 풀리는 시각부터 셌고, 앞으로 쉬는 시간은 빼지 않았어요`
    : `${base} — 사용 한도로 쉬는 시간은 빼지 않았어요`;
  return {
    remainingTasks,
    typicalRunMinutes,
    sampleSize,
    // Past the range a Date can hold (absurd inputs) there is no honest time to give.
    etaAt: Math.abs(etaMs) <= MAX_DATE_MS ? new Date(etaMs).toISOString() : null,
    basis,
  };
}

/** The latest wake-up time among the engines that still have work waiting — the others are not held up. */
function sleepUntilFor(engines: TaskEngine[]): string | null {
  let latest: string | null = null;
  for (const engine of engines) {
    const q = getQuotaState(engine);
    if (q.sleeping && q.sleepUntil && (latest === null || Date.parse(q.sleepUntil) > Date.parse(latest))) {
      latest = q.sleepUntil;
    }
  }
  return latest;
}

export function registerForecastRoutes(app: FastifyInstance): void {
  /** M55 ⑤: when the queue will be done, as a plain guess. */
  app.get('/api/forecast', async () => {
    const remaining = remainingWork();
    return computeForecast({
      remainingTasks: remaining.tasks,
      runDurationsMs: listRecentCompletedRunDurationsMs(),
      // The scheduler runs one task per folder, up to maxConcurrentRuns folders.
      concurrency: Math.max(1, Math.min(config.maxConcurrentRuns, remaining.workspaces)),
      now: new Date(),
      sleepUntil: sleepUntilFor(remaining.engines),
    });
  });
}
