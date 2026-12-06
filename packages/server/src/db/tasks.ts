import {
  DEFAULT_TASK_ENGINE,
  PRECHECK_CODES,
  TASK_HOLD_REASONS,
  TASK_ISOLATION_REASONS,
  type PrecheckWarning,
  type Task,
  type TaskEngine,
  type TaskHoldReason,
  type TaskIsolationReason,
  type TaskStatus,
} from '@aiteam/shared';
import { removeTaskAttachments } from '../attachments/index.js';
import { getDb, prepareCached } from './index.js';
import { queueStateChanged } from './queue-signal.js';

interface TaskRow {
  id: string;
  title: string | null;
  prompt: string;
  preset: string;
  workspace_path: string;
  priority: number;
  position: number;
  status: TaskStatus;
  run_id: string | null;
  parent_task_id: string | null;
  engine: TaskEngine | null;
  isolated: number | null;
  worktree_path: string | null;
  plan_first: number | null;
  hold_reason: string | null;
  request: string | null;
  solo: number | null;
  precheck: string | null;
  work_branch: string | null;
  isolated_reason: string | null;
  created_at: string;
  updated_at: string;
}

function rowToTask(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title ?? '',
    prompt: row.prompt,
    preset: row.preset,
    workspacePath: row.workspace_path,
    priority: row.priority,
    position: row.position,
    status: row.status,
    runId: row.run_id,
    parentTaskId: row.parent_task_id,
    engine: row.engine === 'codex' ? 'codex' : 'claude',
    isolated: row.isolated === 1,
    workBranch: row.work_branch ?? null,
    // A reason this build does not know reads as none, like hold_reason.
    isolatedReason: (TASK_ISOLATION_REASONS as readonly string[]).includes(row.isolated_reason ?? '')
      ? (row.isolated_reason as TaskIsolationReason)
      : null,
    planFirst: row.plan_first === 1,
    solo: row.solo === 1,
    request: row.request ?? null,
    precheck: parsePrecheck(row.precheck),
    // A value this build does not know (a newer version wrote it) reads as "no hold".
    holdReason: (TASK_HOLD_REASONS as readonly string[]).includes(row.hold_reason ?? '')
      ? (row.hold_reason as TaskHoldReason)
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The stored warning list; anything unreadable (or a code this build doesn't know) is dropped, never thrown. */
function parsePrecheck(raw: string | null): PrecheckWarning[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (w): w is PrecheckWarning =>
        w != null &&
        typeof w === 'object' &&
        (PRECHECK_CODES as readonly string[]).includes((w as PrecheckWarning).code) &&
        typeof (w as PrecheckWarning).message === 'string',
    );
  } catch {
    return [];
  }
}

function storePrecheck(warnings: readonly PrecheckWarning[] | undefined): string | null {
  return warnings && warnings.length > 0 ? JSON.stringify(warnings) : null;
}

export interface CreateTaskInput {
  id: string;
  title?: string;
  prompt: string;
  preset: string;
  workspacePath: string;
  priority?: number;
  /** Set for a follow-up task that continues a finished one. */
  parentTaskId?: string | null;
  /** Coding agent to run it on; defaults to Codex for new work. */
  engine?: TaskEngine;
  /** M55: run in its own git worktree, beside other work in the same repo. */
  isolated?: boolean;
  /** M55-④: stop after the planner's spec and wait for the owner's OK. */
  planFirst?: boolean;
  /** M59 혼자 빠르게: one engineer only. */
  solo?: boolean;
  /** M59: the owner's own words when `prompt` carries a follow-up's context. */
  request?: string | null;
  /** M59: what the submit-time check found the team cannot do. */
  precheck?: PrecheckWarning[];
}

function nextPosition(): number {
  const row = getDb()
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM tasks')
    .get() as { next: number };
  return row.next;
}

/** Inserts a task at the end of the queue (position = current max + 1), status 'pending'. */
export function insertTask(input: CreateTaskInput): Task {
  const now = new Date().toISOString();
  const position = nextPosition();
  getDb()
    .prepare(
      `INSERT INTO tasks (id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, engine, isolated, plan_first, solo, request, precheck, created_at, updated_at)
       VALUES (@id, @title, @prompt, @preset, @workspacePath, @priority, @position, 'pending', NULL, @parentTaskId, @engine, @isolated, @planFirst, @solo, @request, @precheck, @createdAt, @updatedAt)`,
    )
    .run({
      id: input.id,
      title: input.title ?? null,
      prompt: input.prompt,
      preset: input.preset,
      workspacePath: input.workspacePath,
      priority: input.priority ?? 0,
      parentTaskId: input.parentTaskId ?? null,
      engine: input.engine ?? DEFAULT_TASK_ENGINE,
      isolated: input.isolated ? 1 : 0,
      planFirst: input.planFirst ? 1 : 0,
      solo: input.solo ? 1 : 0,
      request: input.request?.trim() || null,
      precheck: storePrecheck(input.precheck),
      position,
      createdAt: now,
      updatedAt: now,
    });
  queueStateChanged();
  return getTask(input.id)!;
}

export function getTask(id: string): Task | undefined {
  const row = getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  return row ? rowToTask(row) : undefined;
}

/** Highest priority first, then insertion order — the same ordering the scheduler uses. */
export function listTasks(): Task[] {
  const rows = getDb()
    .prepare('SELECT * FROM tasks ORDER BY priority DESC, position ASC')
    .all() as TaskRow[];
  return rows.map(rowToTask);
}

/**
 * Distinct workspace paths this queue has used, most recently first — the
 * "내가 쓰던 프로젝트" quick-picks in the task form, so a returning path
 * never has to be typed twice.
 */
export function listRecentWorkspaces(limit = 8): string[] {
  const rows = getDb()
    .prepare(
      `SELECT workspace_path, MAX(created_at) AS last_used
         FROM tasks GROUP BY workspace_path
         ORDER BY last_used DESC LIMIT ?`,
    )
    .all(limit) as Array<{ workspace_path: string }>;
  return rows.map((r) => r.workspace_path);
}

export interface UpdateTaskInput {
  title?: string;
  /** Only ever changed while a task is still 'pending' — enforced in the route. */
  prompt?: string;
  priority?: number;
  position?: number;
  status?: TaskStatus;
  runId?: string | null;
  /** M55: only changed while a task is still 'pending' (route), or when the scheduler falls back to the shared folder. */
  isolated?: boolean;
  /** Only changed while a task is still 'pending' — enforced in the route. */
  planFirst?: boolean;
  /** Only changed while a task is still 'pending' — enforced in the route. */
  solo?: boolean;
  /** Re-derived with `prompt` when the owner rewords a pending task; null = judge `prompt` itself. */
  request?: string | null;
  /** Re-checked with `prompt`. */
  precheck?: PrecheckWarning[];
}

/** Partial update — only fields present in `input` are changed. Returns undefined if the task doesn't exist. */
export function updateTask(id: string, input: UpdateTaskInput): Task | undefined {
  const existing = getTask(id);
  if (!existing) return undefined;

  const next = {
    title: input.title ?? existing.title,
    prompt: input.prompt ?? existing.prompt,
    priority: input.priority ?? existing.priority,
    position: input.position ?? existing.position,
    status: input.status ?? existing.status,
    runId: input.runId !== undefined ? input.runId : existing.runId,
    isolated: (input.isolated ?? existing.isolated ?? false) ? 1 : 0,
    planFirst: (input.planFirst ?? existing.planFirst) ? 1 : 0,
    solo: (input.solo ?? existing.solo) ? 1 : 0,
    request: input.request !== undefined ? input.request?.trim() || null : (existing.request ?? null),
    precheck: input.precheck !== undefined ? storePrecheck(input.precheck) : storePrecheck(existing.precheck),
    // A hold only means something on a paused task. Any other status — cancelled,
    // retried, completed — ends it, so a stale hold can never make a task that
    // is supposed to run (or is finished) look like it is waiting for the owner.
    // Owner-facing: release it with releasePlanHold(), not by editing this.
    holdReason: (input.status ?? existing.status) === 'paused' ? existing.holdReason ?? null : null,
  };

  getDb()
    .prepare(
      `UPDATE tasks SET title = @title, prompt = @prompt, priority = @priority, position = @position, status = @status, run_id = @runId, isolated = @isolated, plan_first = @planFirst, solo = @solo, request = @request, precheck = @precheck, hold_reason = @holdReason, updated_at = @updatedAt WHERE id = @id`,
    )
    .run({ id, ...next, updatedAt: new Date().toISOString() });
  queueStateChanged();

  return getTask(id);
}

/**
 * The task that owns a run. Backed by idx_tasks_run — the merge route used to
 * pull the entire queue and `.find()` through it in JS for this.
 */
export function getTaskByRunId(runId: string): Task | undefined {
  const row = getDb().prepare('SELECT * FROM tasks WHERE run_id = ? LIMIT 1').get(runId) as
    | TaskRow
    | undefined;
  return row ? rowToTask(row) : undefined;
}

/**
 * Every task pointing at a workspace. The delete flow uses this twice: to warn
 * that other queued work shares the folder (follow-up tasks always do), and to
 * clear those rows once the folder is gone.
 */
/** When the queue last changed at all — newest task updatedAt, or null when there are no tasks. */
export function lastTaskActivityAt(): string | null {
  const row = prepareCached('SELECT MAX(updated_at) AS at FROM tasks').get() as { at: string | null };
  return row.at;
}

export function listTasksByWorkspace(workspacePath: string): Task[] {
  const rows = getDb()
    .prepare('SELECT * FROM tasks WHERE workspace_path = ? ORDER BY position ASC')
    .all(workspacePath) as TaskRow[];
  return rows.map(rowToTask);
}

/** Removes every task row for a workspace (and their attached pictures, M59). Returns how many were deleted. */
export function deleteTasksByWorkspace(workspacePath: string): number {
  const ids = getDb().prepare('SELECT id FROM tasks WHERE workspace_path = ?').all(workspacePath) as Array<{ id: string }>;
  const changes = getDb().prepare('DELETE FROM tasks WHERE workspace_path = ?').run(workspacePath).changes;
  for (const { id } of ids) removeTaskAttachments(id);
  if (changes > 0) queueStateChanged();
  return changes;
}

/** Removes one task row; its attached pictures go with it (M59). */
export function deleteTask(id: string): boolean {
  const result = getDb().prepare('DELETE FROM tasks WHERE id = ?').run(id);
  if (result.changes > 0) {
    removeTaskAttachments(id);
    // A deleted failure or plan hold no longer blocks the work queued behind it.
    queueStateChanged();
  }
  return result.changes > 0;
}

/**
 * Where an isolated task's git worktree lives (M55), or null when it has none
 * (not isolated, not started yet, already cleaned up). Kept apart from Task
 * because it is the server's bookkeeping, not something the screen shows.
 */
export function getTaskWorktreePath(id: string): string | null {
  const row = getDb().prepare('SELECT worktree_path FROM tasks WHERE id = ?').get(id) as
    | { worktree_path: string | null }
    | undefined;
  return row?.worktree_path ?? null;
}

/** Writes the worktree path down — so a resume goes back to it — or clears it with null. */
export function setTaskWorktreePath(id: string, path: string | null): void {
  getDb().prepare('UPDATE tasks SET worktree_path = ? WHERE id = ?').run(path, id);
}

// --- M59-E 내 폴더에 반영: where an isolated task's result is -------------------

/** The branch an isolated task's commits go onto, or null to forget it (it runs in the folder itself). */
export function setTaskWorkBranch(id: string, branch: string | null): void {
  getDb().prepare('UPDATE tasks SET work_branch = ? WHERE id = ?').run(branch, id);
}

/**
 * The commit its branch was at when the task finished — what 내 폴더에 반영
 * merges, so a later task continuing the same branch is not swept in with it.
 * Server bookkeeping, like worktree_path: not part of Task.
 */
export function getTaskWorkHead(id: string): string | null {
  const row = getDb().prepare('SELECT work_head FROM tasks WHERE id = ?').get(id) as
    | { work_head: string | null }
    | undefined;
  return row?.work_head ?? null;
}

export function setTaskWorkHead(id: string, sha: string | null): void {
  getDb().prepare('UPDATE tasks SET work_head = ? WHERE id = ?').run(sha, id);
}

/** Why the task went to its own workspace unasked; null = the owner chose (or it did not). */
export function setTaskIsolatedReason(id: string, reason: TaskIsolationReason | null): void {
  getDb().prepare('UPDATE tasks SET isolated_reason = ? WHERE id = ?').run(reason, id);
}

/** Every task in a folder that still has a worktree recorded. */
export function listTaskWorktrees(workspacePath: string): Array<{ taskId: string; path: string }> {
  const rows = getDb()
    .prepare('SELECT id, worktree_path FROM tasks WHERE workspace_path = ? AND worktree_path IS NOT NULL')
    .all(workspacePath) as Array<{ id: string; worktree_path: string }>;
  return rows.map((r) => ({ taskId: r.id, path: r.worktree_path }));
}

/**
 * The task the scheduler should run next: highest priority, then insertion
 * order. Includes 'paused' tasks (rate-limited mid-run, per M6's pipeline
 * pause path) so they become eligible again — actual "wait until resetsAt"
 * timing is M8; for now a paused task is just as pickable as a pending one.
 *
 * `excludeWorkspaces` (M12) skips workspaces that already have a run active
 * under the concurrent scheduler — two tasks racing `git commit` in the same
 * checkout would corrupt it, so at most one task per workspace path may be
 * in flight at a time no matter how many concurrency slots are free.
 *
 * Except an `isolated` task (M55): it works in its own git worktree, so it
 * does not share that checkout and is not held back by it.
 */
export function findNextTask(
  excludeWorkspaces: string[] = [],
  /** Engines whose usage window is exhausted right now (M51) — their tasks wait, the others don't. */
  excludeEngines: TaskEngine[] = [],
): Task | undefined {
  const exclusion =
    (excludeWorkspaces.length > 0
      ? `AND (t.isolated = 1 OR t.workspace_path NOT IN (${excludeWorkspaces.map(() => '?').join(', ')}))`
      : '') +
    (excludeEngines.length > 0 ? ` AND t.engine NOT IN (${excludeEngines.map(() => '?').join(', ')})` : '');

  // Cached per shape (M60): the scheduler asks this several times a tick.
  const row = prepareCached(
    `SELECT t.* FROM tasks t
      WHERE t.status IN ('pending', 'paused')
        AND t.hold_reason IS NULL
        ${exclusion}
        ${BLOCKED_BY_EARLIER_FAILURE}
      ORDER BY t.priority DESC, t.position ASC
      LIMIT 1`,
  ).get(...excludeWorkspaces, ...excludeEngines) as TaskRow | undefined;
  return row ? rowToTask(row) : undefined;
}

/**
 * Holds back work queued behind a failure in the same folder (M17).
 *
 * Tasks in one workspace are a chain: each builds on the files the previous
 * ones committed. Without this, a ten-task project where step 3 dies leaves
 * steps 4–10 running one after another on top of a half-finished, broken
 * checkout — and the owner wakes up to seven tasks that all "ran" against a
 * state nobody intended. Stopping at the break is what makes a long queue
 * safe to leave alone overnight.
 *
 * Only 'pending' work is held. A 'paused' task already started (it was rate
 * limited mid-run), so its own stages are committed and it must be free to
 * finish rather than be stranded by an unrelated later failure.
 *
 * Clearing the block is the existing repertoire: retry the failed task, or
 * drop it from the list. Both already exist and both are deliberate.
 *
 * An isolated task (M55) that failed never blocks anyone: it worked in its own
 * worktree, so the folder's own checkout is exactly as it was. (An isolated
 * task is still held back by a failed ordinary one — it starts from the
 * checkout's HEAD, which that failure's [wip] commits are part of.)
 *
 * A task waiting on the owner's plan approval (M55-④) blocks the same way, and
 * for the same reason: it has not written any code yet, and everything queued
 * behind it assumes its code is there. Letting the next task in the folder run
 * first would commit on top of a checkout the held task's plan was never
 * written against, and the held task would later resume onto someone else's
 * changes. Other folders are untouched, and so are tasks queued BEFORE the held
 * one — only the chain behind it waits, until the owner approves or removes it.
 */
const BLOCKED_BY_EARLIER_FAILURE = `
  AND (
    t.status = 'paused'
    OR NOT EXISTS (
      SELECT 1 FROM tasks blocker
       WHERE blocker.workspace_path = t.workspace_path
         AND blocker.isolated = 0
         AND (blocker.status = 'failed' OR blocker.hold_reason IS NOT NULL)
         AND blocker.position < t.position
    )
  )`;

/**
 * Tasks the scheduler is holding back because something earlier in the same
 * folder failed — the queue shows these as 보류 rather than silently looking
 * like they are still waiting their turn.
 */
export function listBlockedTaskIds(): Set<string> {
  const rows = getDb()
    .prepare(
      `SELECT t.id FROM tasks t
        WHERE t.status = 'pending'
          AND EXISTS (
            SELECT 1 FROM tasks blocker
             WHERE blocker.workspace_path = t.workspace_path
               AND blocker.isolated = 0
               AND (blocker.status = 'failed' OR blocker.hold_reason IS NOT NULL)
               AND blocker.position < t.position
          )`,
    )
    .all() as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}

// --- M55-④ plan approval -----------------------------------------------------

/**
 * Parks a task on the owner's plan approval: paused, with a hold the scheduler
 * will not resume by itself. Returns undefined if the task is gone.
 */
export function holdTaskForPlan(id: string): Task | undefined {
  const result = getDb()
    .prepare(
      `UPDATE tasks SET status = 'paused', hold_reason = 'plan-approval', updated_at = ? WHERE id = ?`,
    )
    .run(new Date().toISOString(), id);
  if (result.changes === 0) return undefined;
  queueStateChanged();
  return getTask(id);
}

/**
 * Lets a task held on plan approval go again, with an optional note for the
 * next stage that actually runs. The WHERE clause is the lock: of two
 * simultaneous approvals only one still finds the hold in place, so a double
 * click cannot queue the note twice. Returns false when the task was not on a
 * plan hold (or does not exist).
 */
export function releasePlanHold(id: string, note: string | null): boolean {
  const result = getDb()
    .prepare(
      `UPDATE tasks SET hold_reason = NULL, plan_note = ?, updated_at = ?
        WHERE id = ? AND status = 'paused' AND hold_reason = 'plan-approval'`,
    )
    .run(note, new Date().toISOString(), id);
  if (result.changes > 0) queueStateChanged();
  return result.changes > 0;
}

/**
 * Release the hold AND drop the plan in one step, so the planner runs again
 * (M55-④ revise). One transaction: the hold must never be released while the
 * old plan is still on file, or the scheduler could resume the task, see the
 * plan, and skip straight past the planner the owner asked to redo.
 */
export function releasePlanHoldForRevision(id: string, runId: string | null, note: string): boolean {
  const db = getDb();
  return db.transaction((): boolean => {
    if (!releasePlanHold(id, note)) return false;
    if (runId) db.prepare("DELETE FROM artifacts WHERE run_id = ? AND type = 'plan'").run(runId);
    return true;
  })();
}

/** The owner's pending note for the run's task, if one is waiting to be handed to a stage. */
export function getPlanNoteByRunId(runId: string): string | null {
  const row = getDb().prepare('SELECT plan_note FROM tasks WHERE run_id = ? LIMIT 1').get(runId) as
    | { plan_note: string | null }
    | undefined;
  return row?.plan_note ? row.plan_note : null;
}

/** Marks the note as handed over, so no later stage gets it again. */
export function clearPlanNoteByRunId(runId: string): void {
  getDb().prepare('UPDATE tasks SET plan_note = NULL WHERE run_id = ? AND plan_note IS NOT NULL').run(runId);
}
