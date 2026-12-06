import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { dismissOpenBacklog, getBacklogItem, listBacklog, updateBacklogStatus } from '../../db/backlog.js';
import { insertTask } from '../../db/tasks.js';
import { precheckRequest } from '../../presets/precheck.js';
import { broadcast } from '../../ws/hub.js';
import { validateWorkspacePath } from './shared.js';

export function registerBacklogRoutes(app: FastifyInstance): void {
  // --- improvement backlog: what to come back and fix later ---

  app.get('/api/backlog', async (request) => {
    const { all } = request.query as { all?: string };
    return { backlog: listBacklog(all === '1' || all === 'true') };
  });

  /**
   * Promotes a backlog item into a real queued task. This is the "언제든지
   * 수정 가능" loop: a finished run leaves suggestions behind, and one click
   * turns any of them into the next night's work — no retyping the context.
   */
  app.post('/api/backlog/:id/queue', async (request, reply) => {
    const { id } = request.params as { id: string };
    const item = getBacklogItem(id);
    if (!item) return reply.code(404).send({ error: `Backlog item "${id}" not found` });
    if (item.status === 'queued') {
      return reply.code(409).send({ error: '이미 작업으로 등록된 항목이에요', taskId: item.taskId });
    }

    const workspaceError = validateWorkspacePath(item.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const task = insertTask({
      id: randomUUID(),
      title: item.title,
      // Carry the CEO's reasoning into the prompt so the next run starts with
      // the context that produced the suggestion, not just its headline.
      prompt: `${item.title}\n\n${item.detail}`,
      preset: 'auto',
      workspacePath: item.workspacePath,
      precheck: precheckRequest(`${item.title}\n\n${item.detail}`, { workspacePath: item.workspacePath }),
    });
    updateBacklogStatus(id, 'queued', task.id);

    broadcast({
      type: 'task-queued',
      taskId: task.id,
      title: task.title,
      status: task.status,
      createdAt: task.createdAt,
    });
    return reply.code(201).send(task);
  });

  /**
   * "전부 안 할래요" — turns down every open suggestion at once, or only one
   * source's (the scout's, typically). A panel of 70 ideas cannot be cleared
   * one 안 할래요 at a time.
   */
  app.post('/api/backlog/dismiss-all', async (request) => {
    const body = (request.body ?? {}) as { source?: unknown };
    const source = typeof body.source === 'string' && body.source ? body.source : undefined;
    return { dismissed: dismissOpenBacklog(source) };
  });

  app.post('/api/backlog/:id/dismiss', async (request, reply) => {
    const { id } = request.params as { id: string };
    const updated = updateBacklogStatus(id, 'dismissed');
    if (!updated) return reply.code(404).send({ error: `Backlog item "${id}" not found` });
    return updated;
  });
}
