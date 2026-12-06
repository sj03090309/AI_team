import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  ATTACHMENT_BODY_LIMIT,
  DEFAULT_TASK_ENGINE,
  computeNextRunAt,
  createScheduleSchema,
  updateScheduleSchema,
  type Schedule,
  type TaskEngine,
} from '@aiteam/shared';
import type { ZodError } from 'zod';
import { deleteSchedule, getSchedule, insertSchedule, listSchedules, updateSchedule, type SchedulePatch } from '../../db/schedules.js';
import { codexStatus } from '../../engine/codex-agent.js';
import { claudeCodeStatus } from '../../engine/login-status.js';
import { resolvePreset } from '../../presets/index.js';
import { queueTaskFromSchedule, scheduleBlocker } from '../../schedules/index.js';
import { validateWorkspacePath } from './shared.js';

/** M56-⑧ 반복·예약 작업 — see schedules/index.ts for the clock that fires them. */

const notFound = (id: string) => ({ error: `예약 "${id}"을(를) 찾지 못했어요. 목록을 새로고침해 보세요.` });

/** The first zod message, said plainly — the owner reads this, not a developer. */
function firstIssue(error: ZodError): string {
  return error.issues[0]?.message ?? '입력한 내용을 다시 확인해 주세요';
}

function presetError(preset: string): string | null {
  return preset !== 'auto' && !resolvePreset(preset) ? `"${preset}" 팀 구성은 없어요` : null;
}

/** Same check as POST /api/tasks — said now, while the owner is still at the keyboard. */
async function engineError(engine: TaskEngine): Promise<string | null> {
  if (process.env.AITEAM_TEST_FAKE_ENGINE === '1') return null;
  return engine === 'codex' ? (await codexStatus()).reason : (await claudeCodeStatus()).reason;
}

function nextIso(rule: Pick<Schedule, 'repeat' | 'timeOfDay' | 'weekday'>, now = new Date()): string | null {
  return computeNextRunAt(rule, now)?.toISOString() ?? null;
}

export function registerScheduleRoutes(app: FastifyInstance): void {
  app.get('/api/schedules', async () => ({ schedules: listSchedules() }));

  // The pictures' body limit only so the refusal below can be said plainly
  // instead of a bare "body too large" (M59).
  app.post('/api/schedules', { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (request, reply) => {
    // Pictures on a schedule are not supported yet (M59 사진 첨부): the
    // schedule would have to keep them and hand a copy to every run.
    const sent = (request.body as { images?: unknown } | null)?.images;
    if (Array.isArray(sent) && sent.length > 0) {
      return reply.code(400).send({
        error: '예약 작업에는 아직 사진을 붙일 수 없어요. 사진을 빼고 예약하거나, “지금 맡기기”로 보내 주세요.',
      });
    }
    const parsed = createScheduleSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error), issues: parsed.error.issues });
    const body = parsed.data;

    const preset = body.preset?.trim() || 'auto';
    const presetProblem = presetError(preset);
    if (presetProblem) return reply.code(400).send({ error: presetProblem });
    const workspaceError = validateWorkspacePath(body.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });
    const engine = body.engine ?? DEFAULT_TASK_ENGINE;
    const unready = await engineError(engine);
    if (unready) return reply.code(400).send({ error: unready });

    const weekday = body.repeat === 'weekly' ? (body.weekday ?? null) : null;
    const schedule = insertSchedule({
      id: randomUUID(),
      title: body.title,
      prompt: body.prompt,
      workspacePath: body.workspacePath,
      preset,
      engine,
      planFirst: body.planFirst,
      isolated: body.isolated,
      solo: body.solo,
      repeat: body.repeat,
      timeOfDay: body.timeOfDay,
      weekday,
      nextRunAt: nextIso({ repeat: body.repeat, timeOfDay: body.timeOfDay, weekday }),
    });
    return reply.code(201).send(schedule);
  });

  /**
   * Edit, or switch on/off. Any change to when it runs — or switching it back
   * on — counts the next time again from now, so a one-time schedule turned
   * back on after its moment passed runs at that time tomorrow, not at once.
   */
  app.patch('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const current = getSchedule(id);
    if (!current) return reply.code(404).send(notFound(id));
    const parsed = updateScheduleSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: firstIssue(parsed.error), issues: parsed.error.issues });
    const body = parsed.data;

    if (body.preset !== undefined) {
      const presetProblem = presetError(body.preset);
      if (presetProblem) return reply.code(400).send({ error: presetProblem });
    }
    if (body.workspacePath !== undefined && body.workspacePath !== current.workspacePath) {
      const workspaceError = validateWorkspacePath(body.workspacePath);
      if (workspaceError) return reply.code(400).send({ error: workspaceError });
    }
    if (body.engine !== undefined && body.engine !== current.engine) {
      const unready = await engineError(body.engine);
      if (unready) return reply.code(400).send({ error: unready });
    }

    const repeat = body.repeat ?? current.repeat;
    const timeOfDay = body.timeOfDay ?? current.timeOfDay;
    const weekday = repeat === 'weekly' ? (body.weekday !== undefined ? body.weekday : current.weekday) : null;
    if (repeat === 'weekly' && weekday == null) return reply.code(400).send({ error: '매주 반복은 요일을 골라주세요' });
    const enabled = body.enabled ?? current.enabled;

    const patch: SchedulePatch = {
      title: body.title === undefined ? undefined : body.title?.trim() || null,
      prompt: body.prompt,
      workspacePath: body.workspacePath,
      preset: body.preset,
      engine: body.engine,
      planFirst: body.planFirst,
      isolated: body.isolated,
      solo: body.solo,
      repeat,
      timeOfDay,
      weekday,
      enabled,
    };
    const ruleChanged =
      repeat !== current.repeat || timeOfDay !== current.timeOfDay || weekday !== current.weekday;
    if (!enabled) patch.nextRunAt = null;
    else if (ruleChanged || !current.enabled || current.nextRunAt == null) {
      patch.nextRunAt = nextIso({ repeat, timeOfDay, weekday });
      patch.lastError = null;
    }
    return updateSchedule(id, patch);
  });

  app.delete('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!deleteSchedule(id)) return reply.code(404).send(notFound(id));
    return { deleted: true };
  });

  /** "지금 한 번 실행" — an extra run now. The regular time stays as it was. */
  app.post('/api/schedules/:id/run-now', async (request, reply) => {
    const { id } = request.params as { id: string };
    const schedule = getSchedule(id);
    if (!schedule) return reply.code(404).send(notFound(id));
    const blocker = scheduleBlocker(schedule);
    if (blocker) return reply.code(400).send({ error: blocker });
    const unready = await engineError(schedule.engine);
    if (unready) return reply.code(400).send({ error: unready });

    const task = queueTaskFromSchedule(schedule);
    const updated = updateSchedule(id, { lastRunAt: new Date().toISOString(), lastTaskId: task.id, lastError: null });
    return reply.code(201).send({ task, schedule: updated });
  });
}
