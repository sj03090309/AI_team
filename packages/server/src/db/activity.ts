import type { ActivityEntry, ActivityKind } from '@aiteam/shared';
import { getDb } from './index.js';

/** Rows kept per run — the oldest go first. A long run makes thousands of tool calls; the screen needs the recent ones. */
export const ACTIVITY_MAX_PER_RUN = 500;

interface ActivityRow {
  id: number;
  run_id: string;
  stage: string;
  role: string;
  kind: ActivityKind;
  target: string;
  at: string;
}

function rowToEntry(row: ActivityRow): ActivityEntry {
  return {
    id: row.id,
    runId: row.run_id,
    stage: row.stage,
    role: row.role,
    kind: row.kind,
    target: row.target,
    at: row.at,
  };
}

export type NewActivity = Omit<ActivityEntry, 'id' | 'at'>;

/**
 * Stores one entry and trims the run back to ACTIVITY_MAX_PER_RUN. Insert and
 * trim are one transaction, so the cap holds even if two stages of different
 * runs write at the same moment.
 */
export function insertActivity(input: NewActivity, cap = ACTIVITY_MAX_PER_RUN): ActivityEntry {
  const db = getDb();
  const at = new Date().toISOString();
  return db.transaction((): ActivityEntry => {
    const info = db
      .prepare(
        `INSERT INTO activity (run_id, stage, role, kind, target, at)
         VALUES (@runId, @stage, @role, @kind, @target, @at)`,
      )
      .run({ ...input, at });
    // Everything older than the `cap` newest rows of this run. OFFSET walks
    // the run's slice of idx_activity_run, so this stays cheap per insert.
    db.prepare(
      `DELETE FROM activity
       WHERE run_id = @runId
         AND id <= (SELECT id FROM activity WHERE run_id = @runId ORDER BY id DESC LIMIT 1 OFFSET @cap)`,
    ).run({ runId: input.runId, cap });
    return { ...input, id: Number(info.lastInsertRowid), at };
  })();
}

/** The newest `limit` entries of a run, oldest first (so the screen can append). */
export function listActivityByRun(runId: string, limit: number): ActivityEntry[] {
  const rows = getDb()
    .prepare('SELECT * FROM (SELECT * FROM activity WHERE run_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC')
    .all(runId, limit) as ActivityRow[];
  return rows.map(rowToEntry);
}
