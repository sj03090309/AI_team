import { useEffect, useState } from 'react';
import type { Task } from '@aiteam/shared';
import { getStages, type RunBrief } from '../../api/client';
import { stageProgress, type StageProgress } from './queueGroups';

/**
 * Stage n of m for every running task (M55), so a row can draw ▰▰▱▱ 2/4.
 *
 * The task list only knows which stage a run is in, not how long its pipeline
 * is — that comes from the run's stage list, asked once per running task and
 * again when its stage changes. Any failure (the endpoint not there yet, the
 * server busy) leaves that run without a bar; the row still says whose turn it
 * is, which is all it knew before.
 */
export function useStageProgress(
  tasks: readonly Task[],
  runs: Record<string, RunBrief>,
): Record<string, StageProgress> {
  const [progress, setProgress] = useState<Record<string, StageProgress>>({});

  // "runId:stage" for each running task; the effect re-runs only when one of them changes.
  const key = tasks
    .filter((t) => t.status === 'running' && t.runId)
    .map((t) => `${t.runId}:${runs[t.runId!]?.currentStage ?? ''}`)
    .sort()
    .join('|');

  useEffect(() => {
    if (!key) {
      setProgress((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    let cancelled = false;
    const targets = key.split('|').map((entry) => {
      const i = entry.indexOf(':');
      return { runId: entry.slice(0, i), stage: entry.slice(i + 1) };
    });
    void Promise.all(
      targets.map(async ({ runId, stage }) => {
        try {
          return [runId, stageProgress(await getStages(runId), stage)] as const;
        } catch {
          return [runId, null] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, StageProgress> = {};
      for (const [runId, p] of entries) if (p) next[runId] = p;
      setProgress(next);
    });
    return () => {
      cancelled = true;
    };
  }, [key]);

  return progress;
}
