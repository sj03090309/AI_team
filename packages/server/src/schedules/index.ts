import { randomUUID } from 'node:crypto';
import { computeNextRunAt, type Schedule, type Task } from '@aiteam/shared';
import { listDueSchedules, updateSchedule, type SchedulePatch } from '../db/schedules.js';
import { insertTask } from '../db/tasks.js';
import { validateWorkspacePath } from '../http/routes/shared.js';
import { resolvePreset } from '../presets/index.js';
import { precheckRequest } from '../presets/precheck.js';
import { broadcast } from '../ws/hub.js';

/**
 * M56-⑧ 반복·예약 작업의 시계.
 *
 * Every TICK_MS it looks for switched-on schedules whose time has come and
 * queues one ordinary task for each — exactly what POST /api/tasks does
 * (insertTask + the same 'task-queued' broadcast). The task scheduler polls
 * the queue every few seconds on its own, so nothing else needs waking.
 *
 * The first look happens at boot, so a schedule whose time passed while the
 * server was off fires once then — not once per missed day — and moves on to
 * its next time counted from now.
 */
const TICK_MS = 30_000;

let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Queues the schedule's work as an ordinary task, the way POST /api/tasks does.
 *
 * Nobody is at the keyboard to answer the submit-time check (M59), so what it
 * finds is only written down — on the task, where its page shows it, and in
 * the log — and the work goes ahead.
 */
export function queueTaskFromSchedule(schedule: Schedule): Task {
  const precheck = precheckRequest(schedule.prompt, { engine: schedule.engine, workspacePath: schedule.workspacePath });
  const task = insertTask({
    id: randomUUID(),
    title: schedule.title ?? undefined,
    prompt: schedule.prompt,
    preset: schedule.preset,
    workspacePath: schedule.workspacePath,
    engine: schedule.engine,
    isolated: schedule.isolated,
    planFirst: schedule.planFirst,
    solo: schedule.solo,
    precheck,
  });
  if (precheck.length > 0) {
    console.warn(
      `[schedules] "${label(schedule)}" 예약 작업에 팀이 못 하는 부분이 있어 기록만 하고 진행해요 — ${precheck.map((w) => w.message).join(' / ')}`,
    );
  }
  broadcast({
    type: 'task-queued',
    taskId: task.id,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
  });
  return task;
}

/** Where the schedule goes after its turn: the next matching time, or off for a one-time one. */
export function advancePatch(schedule: Schedule, now: Date): SchedulePatch {
  if (schedule.repeat === 'once') return { enabled: false, nextRunAt: null };
  const next = computeNextRunAt(schedule, now);
  return next ? { nextRunAt: next.toISOString() } : { enabled: false, nextRunAt: null };
}

/** Why this schedule can't be queued right now, or null if it can. */
export function scheduleBlocker(schedule: Schedule): string | null {
  const folder = validateWorkspacePath(schedule.workspacePath);
  if (folder) return folder;
  if (schedule.preset !== 'auto' && !resolvePreset(schedule.preset)) {
    return `"${schedule.preset}" 팀 구성을 더 이상 찾을 수 없어요`;
  }
  return null;
}

export interface FiredSchedule {
  scheduleId: string;
  /** The task it queued, or null if this turn was skipped. */
  taskId: string | null;
  skipped: string | null;
}

/**
 * Queues every due schedule once and moves each to its next time. A schedule
 * whose folder no longer validates is skipped for this turn (the reason is
 * kept on the row for the owner to see) and still moves on, so a deleted
 * folder doesn't retry every 30 seconds.
 */
export function runDueSchedules(now: Date = new Date()): FiredSchedule[] {
  const fired: FiredSchedule[] = [];
  for (const schedule of listDueSchedules(now.toISOString())) {
    const advance = advancePatch(schedule, now);
    const blocker = scheduleBlocker(schedule);
    if (blocker) {
      updateSchedule(schedule.id, { ...advance, lastError: blocker });
      console.warn(`[schedules] "${label(schedule)}" 예약을 이번엔 건너뛰었어요: ${blocker}`);
      fired.push({ scheduleId: schedule.id, taskId: null, skipped: blocker });
      continue;
    }
    const task = queueTaskFromSchedule(schedule);
    updateSchedule(schedule.id, { ...advance, lastRunAt: now.toISOString(), lastTaskId: task.id, lastError: null });
    console.log(`[schedules] "${label(schedule)}" 예약 시각이 되어 작업을 맡겼어요`);
    fired.push({ scheduleId: schedule.id, taskId: task.id, skipped: null });
  }
  return fired;
}

function label(schedule: Schedule): string {
  const text = schedule.title?.trim() || schedule.prompt.trim().split('\n')[0] || schedule.id;
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

function safeRun(): void {
  try {
    runDueSchedules();
  } catch (err) {
    // A broken row must not take the server down — the next tick tries again.
    console.warn(`[schedules] 예약 확인 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Started once at server boot. AITEAM_SCHEDULES=0 turns it off (tests, or the owner). */
export function startScheduleTicker(): void {
  if (timer || process.env.AITEAM_SCHEDULES === '0') return;
  safeRun();
  timer = setInterval(safeRun, TICK_MS);
  timer.unref?.();
}

export function stopScheduleTicker(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
