import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { listArtifactsByRun } from '../../db/artifacts.js';
import { getRun, updateRunLastPauseReason } from '../../db/runs.js';
import { getTask, releasePlanHold, releasePlanHoldForRevision } from '../../db/tasks.js';
import { approvalNote, PLAN_NOTE_MAX_CHARS, revisionNote } from '../../orchestrator/plan-gate.js';
import { broadcast } from '../../ws/hub.js';

/**
 * M55-④ plan approval: what the owner can do with a task that stopped after
 * its plan. Neither route starts anything itself — both just lift the hold,
 * and the scheduler's ordinary resume (a paused task that still has a run)
 * does the rest, which is why the finished planner is skipped on approve and
 * re-run on revise: the resume skips exactly the stages whose artifact exists.
 */

const approveBodySchema = z.object({
  /** Anything the owner wants the team to keep in mind from here on. */
  note: z.string().max(PLAN_NOTE_MAX_CHARS, `메모는 ${PLAN_NOTE_MAX_CHARS}자까지만 적을 수 있어요`).optional(),
});

const reviseBodySchema = z.object({
  feedback: z
    .string()
    .trim()
    .min(1, '무엇을 고치면 좋을지 적어 주세요')
    .max(PLAN_NOTE_MAX_CHARS, `${PLAN_NOTE_MAX_CHARS}자까지만 적을 수 있어요`),
});

const NOT_ON_HOLD = '계획 확인을 기다리는 일이 아니에요 — 목록을 새로고침해서 지금 상태를 확인해 주세요';

export function registerPlanApprovalRoutes(app: FastifyInstance): void {
  /** "이 계획대로 진행해 주세요" — carry on from the stage after the plan. */
  app.post('/api/tasks/:id/approve-plan', async (request, reply) => {
    const { id } = request.params as { id: string };
    // The dashboard always sends a body, but a bare POST should still work.
    const parsed = approveBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request body', issues: parsed.error.issues });
    }

    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    // No await from here to the end of the handler: the check and the release
    // are one uninterrupted step, so a double click finds the hold gone.
    const note = parsed.data.note?.trim();
    if (!releasePlanHold(id, note ? approvalNote(note) : null)) {
      return reply.code(409).send({ error: NOT_ON_HOLD });
    }
    // "계획 확인 대기" no longer describes this run.
    if (task.runId) updateRunLastPauseReason(task.runId, null);

    const updated = getTask(id)!;
    broadcast({ type: 'task-updated', taskId: id, status: updated.status, updatedAt: updated.updatedAt });
    return { approved: true };
  });

  /** "계획을 이렇게 고쳐 주세요" — the planner runs again with the feedback, then the task waits again. */
  app.post('/api/tasks/:id/revise-plan', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reviseBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request body', issues: parsed.error.issues });
    }

    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    const run = task.runId ? getRun(task.runId) : undefined;
    const oldPlan = run ? [...listArtifactsByRun(run.id)].reverse().find((a) => a.type === 'plan') : undefined;
    const previous = (oldPlan?.payload as { summary?: string } | undefined)?.summary ?? '';

    // Lifting the hold and removing the old plan happen together: with the
    // plan still on file the resume would skip the planner and the feedback
    // would go to whichever stage came next.
    if (!releasePlanHoldForRevision(id, run?.id ?? null, revisionNote(previous, parsed.data.feedback))) {
      return reply.code(409).send({ error: NOT_ON_HOLD });
    }
    if (run) updateRunLastPauseReason(run.id, '계획을 다시 쓰는 중');

    const updated = getTask(id)!;
    broadcast({ type: 'task-updated', taskId: id, status: updated.status, updatedAt: updated.updatedAt });
    return { revising: true };
  });
}
