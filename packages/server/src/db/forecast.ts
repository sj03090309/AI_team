import type { TaskEngine } from '@aiteam/shared';
import { getDb } from './index.js';

/** How many of the latest completed runs the typical duration is taken from. */
export const FORECAST_SAMPLE_RUNS = 20;

/**
 * Wall-clock milliseconds of the most recent completed runs, newest first.
 * Rows with unreadable times are left out.
 *
 * The end is the run's last real work — its last stage end, else its last
 * token spend — not `runs.updated_at`: that moves again long after the work
 * (a PR merged days later, a cleanup), which made a 10-minute run look like a
 * 30-hour one and pushed every forecast out by days.
 */
export function listRecentCompletedRunDurationsMs(limit = FORECAST_SAMPLE_RUNS): number[] {
  const rows = getDb()
    .prepare(
      `SELECT r.created_at AS created_at,
              COALESCE(
                (SELECT MAX(ended_at) FROM stage_times s WHERE s.run_id = r.id),
                (SELECT MAX(created_at) FROM ledger l WHERE l.run_id = r.id),
                r.updated_at
              ) AS ended_at
         FROM runs r
        WHERE r.status = 'completed'
        ORDER BY r.created_at DESC
        LIMIT ?`,
    )
    .all(limit) as Array<{ created_at: string; ended_at: string }>;
  return rows
    .map((r) => Date.parse(r.ended_at) - Date.parse(r.created_at))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
}

export interface RemainingWork {
  tasks: number;
  /** Distinct folders among them — the scheduler runs one task per folder at a time. */
  workspaces: number;
  /** Engines they will run on, to know whose usage-limit sleep matters. */
  engines: TaskEngine[];
}

/**
 * Tasks that have yet to finish: waiting, paused, or running now. A task held
 * for the owner (plan approval, M55-④) is left out — nothing moves until the
 * owner answers, so no clock can say when it will be done.
 */
export function remainingWork(): RemainingWork {
  const rows = getDb()
    .prepare(
      "SELECT workspace_path, engine FROM tasks WHERE status IN ('pending', 'paused', 'running') AND hold_reason IS NULL",
    )
    .all() as Array<{ workspace_path: string; engine: string }>;
  return {
    tasks: rows.length,
    workspaces: new Set(rows.map((r) => r.workspace_path)).size,
    // Same reading of the column as db/tasks.ts: anything that is not 'codex' ran on Claude.
    engines: [...new Set(rows.map((r): TaskEngine => (r.engine === 'codex' ? 'codex' : 'claude')))],
  };
}
