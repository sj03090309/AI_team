import { randomUUID } from 'node:crypto';
import { getDb } from './index.js';

export type BacklogStatus = 'open' | 'queued' | 'dismissed';

export interface BacklogItem {
  id: string;
  title: string;
  detail: string;
  /** e.g. "ceo" / "techlead" — which stage raised it. */
  source: string;
  runId: string | null;
  workspacePath: string;
  status: BacklogStatus;
  /** Set once promoted into the task queue. */
  taskId: string | null;
  createdAt: string;
  updatedAt: string;
}

interface BacklogRow {
  id: string;
  title: string;
  detail: string;
  source: string;
  run_id: string | null;
  workspace_path: string;
  status: BacklogStatus;
  task_id: string | null;
  created_at: string;
  updated_at: string;
}

function rowToItem(row: BacklogRow): BacklogItem {
  return {
    id: row.id,
    title: row.title,
    detail: row.detail,
    source: row.source,
    runId: row.run_id,
    workspacePath: row.workspace_path,
    status: row.status,
    taskId: row.task_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateBacklogInput {
  title: string;
  detail: string;
  source: string;
  runId?: string | null;
  workspacePath: string;
}

/**
 * Files an improvement suggestion. Deduplicated by (workspace, title) among
 * still-open items so a repeated run doesn't stack identical entries — the
 * backlog is only useful if it stays short enough to read.
 */
export function insertBacklogItem(input: CreateBacklogInput): BacklogItem | undefined {
  const existing = getDb()
    .prepare(
      "SELECT * FROM backlog WHERE workspace_path = ? AND title = ? AND status = 'open'",
    )
    .get(input.workspacePath, input.title) as BacklogRow | undefined;
  if (existing) return rowToItem(existing);

  const now = new Date().toISOString();
  const id = randomUUID();
  getDb()
    .prepare(
      `INSERT INTO backlog (id, title, detail, source, run_id, workspace_path, status, task_id, created_at, updated_at)
       VALUES (@id, @title, @detail, @source, @runId, @workspacePath, 'open', NULL, @now, @now)`,
    )
    .run({
      id,
      title: input.title,
      detail: input.detail,
      source: input.source,
      runId: input.runId ?? null,
      workspacePath: input.workspacePath,
      now,
    });
  return getBacklogItem(id);
}

export function getBacklogItem(id: string): BacklogItem | undefined {
  const row = getDb().prepare('SELECT * FROM backlog WHERE id = ?').get(id) as BacklogRow | undefined;
  return row ? rowToItem(row) : undefined;
}

/** Newest first; open items only unless `all` is set. */
export function listBacklog(all = false): BacklogItem[] {
  const sql = all
    ? 'SELECT * FROM backlog ORDER BY created_at DESC'
    : "SELECT * FROM backlog WHERE status = 'open' ORDER BY created_at DESC";
  return (getDb().prepare(sql).all() as BacklogRow[]).map(rowToItem);
}

/** Drops backlog items for a workspace that no longer exists. */
export function deleteBacklogByWorkspace(workspacePath: string): number {
  return getDb().prepare('DELETE FROM backlog WHERE workspace_path = ?').run(workspacePath).changes;
}

/**
 * Turns down every open suggestion at once — optionally only one source's.
 * Returns how many were dismissed. Dismissed, not deleted: the scout reads
 * turned-down titles so it doesn't suggest them again.
 */
export function dismissOpenBacklog(source?: string): number {
  const now = new Date().toISOString();
  const db = getDb();
  return source
    ? db
        .prepare("UPDATE backlog SET status = 'dismissed', updated_at = ? WHERE status = 'open' AND source = ?")
        .run(now, source).changes
    : db.prepare("UPDATE backlog SET status = 'dismissed', updated_at = ? WHERE status = 'open'").run(now).changes;
}

export function updateBacklogStatus(
  id: string,
  status: BacklogStatus,
  taskId?: string | null,
): BacklogItem | undefined {
  const existing = getBacklogItem(id);
  if (!existing) return undefined;
  getDb()
    .prepare('UPDATE backlog SET status = @status, task_id = @taskId, updated_at = @now WHERE id = @id')
    .run({
      id,
      status,
      taskId: taskId !== undefined ? taskId : existing.taskId,
      now: new Date().toISOString(),
    });
  return getBacklogItem(id);
}
