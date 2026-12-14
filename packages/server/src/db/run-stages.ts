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

// --- M59 인수인계 ---------------------------------------------------------------

/** Writes down where a run started (the first value wins — a resume never moves it). */
export function setRunBaseSha(runId: string, sha: string): void {
  getDb()
    .prepare('INSERT OR IGNORE INTO run_bases (run_id, base_sha, created_at) VALUES (?, ?, ?)')
    .run(runId, sha, new Date().toISOString());
}

/** Writes down which GitHub repository a run's folder pointed at (the first value wins). */
export function setRunOrigin(runId: string, repo: string): void {
  getDb()
    .prepare('INSERT OR IGNORE INTO run_origins (run_id, repo, created_at) VALUES (?, ?, ?)')
    .run(runId, repo, new Date().toISOString());
}

export function getRunOrigin(runId: string): string | null {
  const row = getDb().prepare('SELECT repo FROM run_origins WHERE run_id = ?').get(runId) as
    | { repo: string }
    | undefined;
  return row?.repo ?? null;
}

/** The commit a run started from, if it was written down. */
export function getRunBaseSha(runId: string): string | null {
  const row = getDb().prepare('SELECT base_sha FROM run_bases WHERE run_id = ?').get(runId) as
    | { base_sha: string }
    | undefined;
  return row?.base_sha ?? null;
}

/** Why a stage stopped part-way — said back to it when it starts again. */
export type InterruptReason = 'rate-limit' | 'connection' | 'cancelled' | 'error' | 'over-budget' | 'auth';

export interface StageResumeNote {
  id: number;
  stage: string;
  produces: string;
  /** HEAD when the interrupted attempt started. */
  baseSha: string;
  /** The [wip] commit it left, null when it had changed nothing. */
  wipSha: string | null;
  files: string[];
  reportTail: string;
  reason: InterruptReason;
  /** The Claude session it was cut off in (M60), null when unknown or not Claude. */
  sessionId: string | null;
  createdAt: string;
}

export function insertStageResumeNote(runId: string, note: Omit<StageResumeNote, 'id' | 'createdAt'>): void {
  getDb()
    .prepare(
      `INSERT INTO stage_resume_notes
         (run_id, stage, produces, base_sha, wip_sha, files_json, report_tail, reason, created_at, consumed_at, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      runId,
      note.stage,
      note.produces,
      note.baseSha,
      note.wipSha,
      JSON.stringify(note.files),
      note.reportTail,
      note.reason,
      new Date().toISOString(),
      note.sessionId,
    );
}

const REASONS: ReadonlySet<string> = new Set<InterruptReason>([
  'rate-limit',
  'connection',
  'cancelled',
  'error',
  'over-budget',
  'auth',
]);

interface ResumeNoteRow {
  id: number;
  stage: string;
  produces: string;
  base_sha: string;
  wip_sha: string | null;
  files_json: string;
  report_tail: string;
  reason: string;
  created_at: string;
  session_id: string | null;
}

/** Interruptions of this stage that no later attempt has finished yet, oldest first. */
export function listPendingResumeNotes(runId: string, stage: string, produces: string): StageResumeNote[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM stage_resume_notes
        WHERE run_id = ? AND stage = ? AND produces = ? AND consumed_at IS NULL
        ORDER BY id ASC`,
    )
    .all(runId, stage, produces) as ResumeNoteRow[];
  return rows.map((r) => {
    let files: string[] = [];
    try {
      const parsed: unknown = JSON.parse(r.files_json);
      if (Array.isArray(parsed)) files = parsed.filter((f): f is string => typeof f === 'string');
    } catch {
      // A damaged list is just an empty one — the commit itself is still there.
    }
    return {
      id: r.id,
      stage: r.stage,
      produces: r.produces,
      baseSha: r.base_sha,
      wipSha: r.wip_sha,
      files,
      reportTail: r.report_tail,
      reason: REASONS.has(r.reason) ? (r.reason as InterruptReason) : 'error',
      sessionId: r.session_id ?? null,
      createdAt: r.created_at,
    };
  });
}

/** The stage finished, so its interruptions are history. */
export function consumeResumeNotes(runId: string, stage: string, produces: string): void {
  getDb()
    .prepare(
      `UPDATE stage_resume_notes SET consumed_at = ?
        WHERE run_id = ? AND stage = ? AND produces = ? AND consumed_at IS NULL`,
    )
    .run(new Date().toISOString(), runId, stage, produces);
}

/** A rollback reverted the work these notes point at — none of them is worth resuming from. */
export function discardResumeNotes(runId: string): void {
  getDb()
    .prepare('UPDATE stage_resume_notes SET consumed_at = ? WHERE run_id = ? AND consumed_at IS NULL')
    .run(new Date().toISOString(), runId);
}

// --- M61 다시 시도는 이어서 -------------------------------------------------------

/**
 * What an owner's retry can grant: one more of a capped fix pass ('rework',
 * 'test-fix'), and (M62) running again what a verification found at fault —
 * 'fix' = an engineer pass for it, the rest = that judge looking once more.
 */
export type RetryPassKind = 'rework' | 'test-fix' | 'fix' | 'review' | 'security-review' | 'test-result';

/**
 * The owner clicked 다시 시도 on rejected work: one more pass of this kind.
 * At most one is open at a time — a second click before it was used grants
 * nothing extra. Returns whether a new one was written.
 */
export function grantRetryPass(runId: string, produces: RetryPassKind): boolean {
  if (hasRetryPass(runId, produces)) return false;
  getDb()
    .prepare('INSERT INTO run_retry_passes (run_id, produces, granted_at, used_at) VALUES (?, ?, ?, NULL)')
    .run(runId, produces, new Date().toISOString());
  return true;
}

/** Whether an extra pass of this kind is granted and not used yet. */
export function hasRetryPass(runId: string, produces: RetryPassKind): boolean {
  return (
    getDb()
      .prepare('SELECT 1 FROM run_retry_passes WHERE run_id = ? AND produces = ? AND used_at IS NULL LIMIT 1')
      .get(runId, produces) !== undefined
  );
}

/**
 * A pass of this kind finished, so whatever was granted for it is spent. Called
 * on every finished pass, not only the granted one, so a grant can never linger
 * and hand out an unasked-for pass later.
 */
export function useRetryPasses(runId: string, produces: RetryPassKind): void {
  getDb()
    .prepare('UPDATE run_retry_passes SET used_at = ? WHERE run_id = ? AND produces = ? AND used_at IS NULL')
    .run(new Date().toISOString(), runId, produces);
}

/** A rollback took the work back — passes granted for the reverted work are void. */
export function discardRetryPasses(runId: string): void {
  getDb()
    .prepare('UPDATE run_retry_passes SET used_at = ? WHERE run_id = ? AND used_at IS NULL')
    .run(new Date().toISOString(), runId);
}
