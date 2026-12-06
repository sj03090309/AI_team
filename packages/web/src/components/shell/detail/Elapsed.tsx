import type { Run, Task } from '@aiteam/shared';
import { useNow } from '../../../useNow';
import { clockMinutes, formatDuration, spanLabel } from '../../journey/journeyModel';

/** When it started and how long it took — or how long it has been going. */
export function Elapsed({ task, run }: { task: Task; run: Run | undefined }) {
  if (!task.runId) return <span className="fact nums">아직 시작 전</span>;
  if (!run) return null;
  if (task.status === 'running') return <RunningFor since={run.createdAt} />;
  if (task.status === 'paused' || task.status === 'pending') {
    return <span className="fact nums">{clockMinutes(run.createdAt)}에 시작</span>;
  }
  return <span className="fact nums">{spanLabel(run.createdAt, run.updatedAt, false)}</span>;
}

/** Its own component so the once-a-second clock re-renders one span, not the whole pane. */
function RunningFor({ since }: { since: string }) {
  const now = useNow(1000);
  const started = Date.parse(since);
  return (
    <span className="fact nums">
      {spanLabel(since, null, true)}
      {Number.isNaN(started) ? '' : ` (${formatDuration(now - started)}째)`}
    </span>
  );
}
