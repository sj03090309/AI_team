import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { inspectRunStages, rollbackRunToStage } from '../../orchestrator/run-stages.js';
import { broadcast } from '../../ws/hub.js';

const rollbackBodySchema = z.object({
  toStage: z.string().min(1, '어느 단계로 되돌릴지 알려 주세요'),
});

/**
 * M55-⑦: a run's stage list and the rollback. Kept apart from routes/runs.ts,
 * which is already busy — registered next to it in http/routes.ts.
 */
export function registerStageRoutes(app: FastifyInstance): void {
  /** The stages in pipeline order, each with its status, times, commit and whether it can be rolled back to. */
  app.get('/api/runs/:id/stages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const inspection = inspectRunStages(id);
    if (!inspection) return reply.code(404).send({ error: `Run "${id}" not found` });
    return { stages: inspection.records };
  });

  /**
   * "여기까지 되돌려 줘" — reverts the commits made after `toStage`, newest
   * first, as new commits. History is never rewritten. Refused (409) while the
   * run is going, after its PR was merged, with unsaved changes in the folder,
   * or when a revert would conflict.
   */
  app.post('/api/runs/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = rollbackBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request body', issues: parsed.error.issues });
    }

    // Synchronous from the first check to the last revert — see rollbackRunToStage.
    const outcome = rollbackRunToStage(id, parsed.data.toStage);

    // A rollback that got part-way still changed the task (it needs a look), so
    // the dashboard hears about it whether or not the whole thing worked.
    if (outcome.task) {
      broadcast({
        type: 'task-updated',
        taskId: outcome.task.id,
        status: outcome.task.status,
        updatedAt: outcome.task.updatedAt,
      });
    }
    if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error });
    return outcome.result;
  });
}
