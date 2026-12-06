import type { FastifyInstance } from 'fastify';
import { getTask } from '../../db/tasks.js';
import { mergeTaskLocally, previewLocalMerge } from '../../orchestrator/land-local.js';
import { broadcast } from '../../ws/hub.js';

/**
 * M59-E "내 폴더에 반영" — the local twin of POST /api/runs/:id/merge, for work
 * done in a separate workspace when there is no PR to merge (or no GitHub at
 * all). The screen asks GET first and shows the owner what will happen; POST
 * does it. Both pass the global loopback/origin guards like every other route.
 */
export function registerLocalMergeRoutes(app: FastifyInstance): void {
  app.get('/api/tasks/:id/local-merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const outcome = previewLocalMerge(id);
    if (!outcome.ok) return reply.code(outcome.status).send({ error: outcome.error });
    return outcome.preview;
  });

  app.post('/api/tasks/:id/local-merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { status, result } = mergeTaskLocally(id);
    if (result.ok) {
      // The task rows did not change, their runs did — every open tab refetches
      // the list on task-updated, which carries the new 반영됨 with it.
      for (const landedId of result.landedTaskIds.length > 0 ? result.landedTaskIds : [id]) {
        const t = getTask(landedId);
        if (t) broadcast({ type: 'task-updated', taskId: t.id, status: t.status, updatedAt: new Date().toISOString() });
      }
      return result;
    }
    return reply.code(status).send({ ...result, error: result.message });
  });
}
