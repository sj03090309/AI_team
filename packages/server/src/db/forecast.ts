import type { TaskEngine } from '@aiteam/shared';
import { getDb } from './index.js';

/** How many of the latest completed runs the typical duration is taken from. */
export const FORECAST_SAMPLE_RUNS = 20;

/** Wall-clock milliseconds of the most recent completed runs, newest first. Rows with unreadable times are left out. */
export function listRecentCompletedRunDurationsMs(limit = FORECAST_SAMPLE_RUNS): number[] {
  const rows = getDb()
    .prepare("SELECT created_at, updated_at FROM runs WHERE status = 'completed' ORDER BY updated_at DESC LIMIT ?")
    .all(limit) as Array<{ created_at: string; updated_at: string }>;
  return rows
    .map((r) => Date.parse(r.updated_at) - Date.parse(r.created_at))
    .filter((ms) => Number.isFinite(ms) && ms > 0);
}

export interface RemainingWork {
  tasks: number;
  /** Distinct folders among them — the scheduler runs one task per folder at a time. */
  workspaces: number;
  /** Engines they will run on, to know whose usage-limit sleep matters. */
  engines: TaskEngine[];
}

/** Tasks that have yet to finish: waiting, paused, or running now. */
export function remainingWork(): RemainingWork {
  const rows = getDb()
    .prepare("SELECT workspace_path, engine FROM tasks WHERE status IN ('pending', 'paused', 'running')")
    .all() as Array<{ workspace_path: string; engine: string }>;
  return {
    tasks: rows.length,
    workspaces: new Set(rows.map((r) => r.workspace_path)).size,
    // Same reading of the column as db/tasks.ts: anything that is not 'codex' ran on Claude.
    engines: [...new Set(rows.map((r): TaskEngine => (r.engine === 'codex' ? 'codex' : 'claude')))],
  };
}
