import { DEFAULT_TASK_ENGINE, type Schedule, type ScheduleRepeat, type TaskEngine } from '@aiteam/shared';
import { getDb } from './index.js';

/** M56-⑧ 반복·예약 작업 — see shared/src/schedules.ts and schedules/ticker.ts. */

interface ScheduleRow {
  id: string;
  title: string | null;
  prompt: string;
  workspace_path: string;
  preset: string;
  engine: TaskEngine;
  plan_first: number;
  isolated: number;
  solo: number | null;
  repeat: ScheduleRepeat;
  time_of_day: string;
  weekday: number | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_task_id: string | null;
  last_error: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function rowToSchedule(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    title: row.title,
    prompt: row.prompt,
    workspacePath: row.workspace_path,
    preset: row.preset,
    engine: row.engine,
    planFirst: row.plan_first === 1,
    isolated: row.isolated === 1,
    solo: row.solo === 1,
    repeat: row.repeat,
    timeOfDay: row.time_of_day,
    weekday: row.weekday,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastTaskId: row.last_task_id,
    lastError: row.last_error,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface InsertScheduleInput {
  id: string;
  title?: string | null;
  prompt: string;
  workspacePath: string;
  preset: string;
  engine?: TaskEngine;
  planFirst?: boolean;
  isolated?: boolean;
  solo?: boolean;
  repeat: ScheduleRepeat;
  timeOfDay: string;
  weekday: number | null;
  nextRunAt: string | null;
}

export function insertSchedule(input: InsertScheduleInput): Schedule {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO schedules (id, title, prompt, workspace_path, preset, engine, plan_first, isolated, solo, repeat, time_of_day, weekday,
         next_run_at, last_run_at, last_task_id, last_error, enabled, created_at, updated_at)
       VALUES (@id, @title, @prompt, @workspacePath, @preset, @engine, @planFirst, @isolated, @solo, @repeat, @timeOfDay, @weekday,
         @nextRunAt, NULL, NULL, NULL, 1, @now, @now)`,
    )
    .run({
      id: input.id,
      title: input.title?.trim() || null,
      prompt: input.prompt,
      workspacePath: input.workspacePath,
      preset: input.preset,
      engine: input.engine ?? DEFAULT_TASK_ENGINE,
      planFirst: input.planFirst ? 1 : 0,
      isolated: input.isolated ? 1 : 0,
      solo: input.solo ? 1 : 0,
      repeat: input.repeat,
      timeOfDay: input.timeOfDay,
      weekday: input.repeat === 'weekly' ? input.weekday : null,
      nextRunAt: input.nextRunAt,
      now,
    });
  return getSchedule(input.id)!;
}

export function getSchedule(id: string): Schedule | undefined {
  const row = getDb().prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
  return row ? rowToSchedule(row) : undefined;
}

/** On ones first, soonest first; then the off ones, newest first. */
export function listSchedules(): Schedule[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM schedules
       ORDER BY enabled DESC, CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END, next_run_at ASC, created_at DESC`,
    )
    .all() as ScheduleRow[];
  return rows.map(rowToSchedule);
}

/** Switched-on schedules whose time has come (next_run_at at or before `nowIso`). */
export function listDueSchedules(nowIso: string): Schedule[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC, created_at ASC`,
    )
    .all(nowIso) as ScheduleRow[];
  return rows.map(rowToSchedule);
}

/** Column-level patch; only keys present are written. */
export interface SchedulePatch {
  title?: string | null;
  prompt?: string;
  workspacePath?: string;
  preset?: string;
  engine?: TaskEngine;
  planFirst?: boolean;
  isolated?: boolean;
  solo?: boolean;
  repeat?: ScheduleRepeat;
  timeOfDay?: string;
  weekday?: number | null;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastTaskId?: string | null;
  lastError?: string | null;
  enabled?: boolean;
}

const COLUMN: Record<keyof SchedulePatch, string> = {
  title: 'title',
  prompt: 'prompt',
  workspacePath: 'workspace_path',
  preset: 'preset',
  engine: 'engine',
  planFirst: 'plan_first',
  isolated: 'isolated',
  solo: 'solo',
  repeat: 'repeat',
  timeOfDay: 'time_of_day',
  weekday: 'weekday',
  nextRunAt: 'next_run_at',
  lastRunAt: 'last_run_at',
  lastTaskId: 'last_task_id',
  lastError: 'last_error',
  enabled: 'enabled',
};

export function updateSchedule(id: string, patch: SchedulePatch): Schedule | undefined {
  const sets: string[] = [];
  const values: Record<string, unknown> = { id, updatedAt: new Date().toISOString() };
  for (const key of Object.keys(COLUMN) as Array<keyof SchedulePatch>) {
    if (!(key in patch) || patch[key] === undefined) continue;
    const value = patch[key];
    sets.push(`${COLUMN[key]} = @${key}`);
    values[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
  }
  if (sets.length > 0) {
    getDb()
      .prepare(`UPDATE schedules SET ${sets.join(', ')}, updated_at = @updatedAt WHERE id = @id`)
      .run(values);
  }
  return getSchedule(id);
}

export function deleteSchedule(id: string): boolean {
  return getDb().prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0;
}
