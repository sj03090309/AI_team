import type { WsEvent } from '@aiteam/shared';
import { insertRunCommit, recordStageEnded, recordStageStarted } from '../db/run-stages.js';
import { watchNestedRepos } from '../security/nested-repos.js';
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

/** Longest subject line before it is cut with "…". */
const COMMIT_SUBJECT_MAX = 100;

/**
 * The message of a stage's finishing commit: `[stage] <first line>` as the
 * subject, and — when the request has more than that one line — the whole
 * request as the body. A many-line request used to become one very long
 * subject (git joins the first paragraph's lines), and since 내 폴더에 반영
 * these commits sit in the owner's own history (M59). A leading markdown
 * heading mark ("## ") is not part of the subject.
 */
export function stageCommitMessage(stage: string, text: string): string {
  const whole = text.trim();
  const firstLine = whole.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
  const plain = firstLine.replace(/^#+\s*/, '');
  const subject = plain.length > COMMIT_SUBJECT_MAX ? `${plain.slice(0, COMMIT_SUBJECT_MAX - 1).trimEnd()}…` : plain;
  return whole === subject ? `[${stage}] ${subject}` : `[${stage}] ${subject}\n\n${whole}`;
}

const watched = new Map<string, () => string[]>();

/** Notes the repositories inside a run's folder before any project code of this pass. */
export function watchRunFolder(runId: string, cwd: string): void {
  watched.set(runId, watchNestedRepos(cwd));
}

/** The last look, when the pass is over. */
export function unwatchRunFolder(runId: string): void {
  const sweep = watched.get(runId);
  watched.delete(runId);
  sweep?.();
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
): { committed: boolean; disabled: string[] } {
  // Before `git add -A`, which would list them.
  const disabled = watched.get(runId)?.() ?? [];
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
  return { ...result, disabled };
}
