import type { Task } from './task.js';

/**
 * M59-E "내 폴더에 반영": a task that worked in its own workspace (a git
 * worktree, on its own `aiteam/...` branch) leaves the owner's folder exactly
 * as it was. Its result only reaches that folder when the owner says so —
 * through a GitHub PR when the folder has one, or by merging the branch
 * straight into the folder's checked-out branch.
 *
 * The rules for "is this still waiting to come in" live here, once, because
 * the list, the task pane, the folder counts and the server's briefing all ask.
 */

/** Why a task went to its own workspace without the owner ticking the box. */
export const TASK_ISOLATION_REASONS = ['dirty-folder', 'parent'] as const;
export type TaskIsolationReason = (typeof TASK_ISOLATION_REASONS)[number];

type LandingTask = Pick<Task, 'id' | 'status' | 'workspacePath' | 'position'> & Partial<Pick<Task, 'workBranch'>>;
type LandingRun = { prNumber: number | null; prMergedAt: string | null };

/**
 * A later task carries this one's branch forward (이어서 작업 on unmerged
 * work): merging that one brings this one's result in too, so this one is
 * not offered on its own. A later task that failed or was stopped does not
 * count — it may never finish, and this result must not be stranded behind it.
 */
export function continuedOnBranch(task: LandingTask, tasks: readonly LandingTask[]): boolean {
  if (!task.workBranch) return false;
  return tasks.some(
    (o) =>
      o.id !== task.id &&
      o.workspacePath === task.workspacePath &&
      o.workBranch === task.workBranch &&
      o.position > task.position &&
      o.status !== 'failed' &&
      o.status !== 'cancelled',
  );
}

/**
 * Finished in its own workspace, not in the owner's folder yet, and nothing
 * else is the way in for it: no PR (a PR is merged on GitHub and then pulled),
 * and no later task on the same branch that will bring it along.
 */
export function awaitsLocalMerge(
  task: LandingTask,
  run: LandingRun | undefined,
  tasks: readonly LandingTask[],
): boolean {
  if (task.status !== 'completed' || !task.workBranch || !run) return false;
  if (run.prMergedAt || run.prNumber != null) return false;
  return !continuedOnBranch(task, tasks);
}

/** Finished, and its result still has to be let in — by a PR merge or by 내 폴더에 반영. */
export function needsLanding(task: LandingTask, run: LandingRun | undefined, tasks: readonly LandingTask[]): boolean {
  if (task.status !== 'completed' || !run) return false;
  if (run.prNumber != null && run.prMergedAt == null) return true;
  return awaitsLocalMerge(task, run, tasks);
}

/** GET /api/tasks/:id/local-merge — what pressing 내 폴더에 반영 would do, said before it is done. */
export interface LocalMergePreview {
  taskId: string;
  /** The owner's folder the result goes into. */
  folder: string;
  /** The branch checked out there right now; null when no branch is (detached). */
  targetBranch: string | null;
  /** The separate workspace's branch the result is on. */
  sourceBranch: string;
  /** Files that would change, at most PREVIEW_FILE_LIMIT of them. */
  files: string[];
  fileCount: number;
  commitCount: number;
  /** Earlier tasks of the same chain whose results come in with this one. */
  includes: Array<{ id: string; title: string }>;
  /** Already in the folder — pressing it only records that. */
  alreadyMerged: boolean;
  /** Why it cannot be done right now, in plain Korean; null = ready. */
  blockedReason: string | null;
  /** The folder's unsaved files, when they are the reason (first few). */
  dirtyFiles: string[];
}

export const PREVIEW_FILE_LIMIT = 30;

/** POST /api/tasks/:id/local-merge */
export type LocalMergeResult =
  | {
      ok: true;
      alreadyMerged: boolean;
      /** Moved the branch forward without a merge commit. */
      fastForward: boolean;
      targetBranch: string;
      fileCount: number;
      /** Every task now marked 반영됨 (this one and earlier ones of its chain). */
      landedTaskIds: string[];
    }
  | {
      ok: false;
      reason: 'dirty' | 'conflict' | 'busy' | 'not-ready' | 'git';
      /** Plain Korean, shown as-is. */
      message: string;
      conflictFiles?: string[];
      dirtyFiles?: string[];
    };

/** What happened to the owner's folder after a PR was merged on GitHub. */
export interface LocalSyncOutcome {
  pulled: boolean;
  /** Plain Korean, shown as-is. */
  message: string;
}
