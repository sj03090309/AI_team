import { getDb } from './index.js';

/**
 * M55-⑦: what a run's stages left behind — when each one started and ended, and
 * the git commits it made in the workspace. The pipeline writes these as it
 * goes; GET /api/runs/:id/stages and the rollback read them back.
 */

export interface StageTime {
  stage: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** A stage begins (again — a retried stage starts over, so its old end is cleared). */
export function recordStageStarted(runId: string, stage: string, at = new Date().toISOString()): void {
  getDb()
    .prepare(
      `INSERT INTO stage_times (run_id, stage, started_at, ended_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(run_id, stage) DO UPDATE SET started_at = excluded.started_at, ended_at = NULL`,
    )
    .run(runId, stage, at);
}

/**
 * A stage ends. Only closes a stage that is open: the resume path announces
 * stages it merely skips as "completed" too, and those must not overwrite the
 * moment they really finished.
 */
export function recordStageEnded(runId: string, stage: string, at = new Date().toISOString()): void {
  getDb()
    .prepare('UPDATE stage_times SET ended_at = ? WHERE run_id = ? AND stage = ? AND ended_at IS NULL')
    .run(at, runId, stage);
}

export function listStageTimes(runId: string): StageTime[] {
  const rows = getDb()
    .prepare('SELECT stage, started_at, ended_at FROM stage_times WHERE run_id = ?')
    .all(runId) as Array<{ stage: string; started_at: string | null; ended_at: string | null }>;
  return rows.map((r) => ({ stage: r.stage, startedAt: r.started_at, endedAt: r.ended_at }));
}

export type RunCommitKind = 'stage' | 'wip';

export interface RunCommit {
  stage: string;
  sha: string;
  subject: string;
  kind: RunCommitKind;
}

/** Writes down a commit the pipeline just made for a stage. */
export function insertRunCommit(runId: string, commit: RunCommit): void {
  getDb()
    .prepare(
      'INSERT INTO run_commits (run_id, stage, sha, subject, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(runId, commit.stage, commit.sha, commit.subject, commit.kind, new Date().toISOString());
}

/** The run's commits, oldest first (the order they were made in). */
export function listRunCommits(runId: string): RunCommit[] {
  const rows = getDb()
    .prepare('SELECT stage, sha, subject, kind FROM run_commits WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as Array<{ stage: string; sha: string; subject: string; kind: string }>;
  return rows.map((r) => ({
    stage: r.stage,
    sha: r.sha,
    subject: r.subject,
    kind: r.kind === 'wip' ? 'wip' : 'stage',
  }));
}
