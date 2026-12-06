import { useMemo } from 'react';
import { useRunStore } from '../../store/runStore';
import { classifyAll, type QueueRow, type StageProgress } from './queueGroups';

/**
 * Every task as a list row, from the store. One place builds them so the
 * status line, the list and the palette cannot disagree about what is in
 * 내 차례. `progress` (stage n/m) only changes the words of running rows; an
 * open question from the team moves a running task into 내 차례 (M59).
 */
export function useQueueRows(progress?: Record<string, StageProgress>): QueueRow[] {
  const tasks = useRunStore((s) => s.tasks);
  const runs = useRunStore((s) => s.runBriefs);
  const blockedIds = useRunStore((s) => s.blockedTaskIds);
  const questions = useRunStore((s) => s.questions);
  const askingRunIds = useMemo(() => new Set(questions.map((q) => q.runId)), [questions]);
  return useMemo(
    () => classifyAll(tasks, { runs, blockedIds, progress, askingRunIds }),
    [tasks, runs, blockedIds, progress, askingRunIds],
  );
}
