import type { WsEvent } from '@aiteam/shared';
import { insertRunCommit, recordStageEnded, recordStageStarted } from '../db/run-stages.js';
import { gitCheckpoint, gitHeadSha } from './workspace-git.js';

/**
 * Bookkeeping for M55-⑦: stage times and stage commits, written by the pipeline
 * as it runs. Everything here is best-effort on purpose — a failure to WRITE
 * DOWN what happened must never fail the work itself — but it is logged, never
 * swallowed, because a rollback that silently has nothing to roll back is a
 * confusing thing to find out at the moment you need it.
 */

/**
 * Wraps the pipeline's event sink so stage-started / stage-completed also land
 * in the stage_times table. Every stage event already passes through one `emit`,
 * so recording here covers all of the pipeline's exits without touching them.
 */
export function withStageLog(runId: string, emit: (event: WsEvent) => void): (event: WsEvent) => void {
  return (event) => {
    try {
      if (event.type === 'stage-started' && event.runId === runId) {
        recordStageStarted(runId, event.stage, event.startedAt);
      } else if (event.type === 'stage-completed' && event.runId === runId) {
        recordStageEnded(runId, event.stage, event.completedAt);
      }
    } catch (err) {
      console.warn(`[pipeline] 단계 시각을 기록하지 못했어요 (run ${runId}): ${err instanceof Error ? err.message : String(err)}`);
    }
    emit(event);
  };
}

/**
 * gitCheckpoint() for a stage, plus a note of the commit it made. The note is
 * what lets a rollback revert exactly this run's commits (including the
 * `[wip]` ones left when a stage was interrupted) instead of guessing from
 * commit messages.
 */
export function stageCheckpoint(
  runId: string,
  cwd: string,
  stage: string,
  message: string,
): { committed: boolean } {
  const result = gitCheckpoint(cwd, message);
  if (result.committed) {
    try {
      insertRunCommit(runId, {
        stage,
        sha: gitHeadSha(cwd),
        subject: message.split('\n')[0].slice(0, 200),
        kind: message.startsWith('[wip]') ? 'wip' : 'stage',
      });
    } catch (err) {
      console.warn(`[pipeline] 커밋을 기록하지 못했어요 (run ${runId}, ${stage}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
