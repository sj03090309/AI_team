import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { deleteBacklogByWorkspace } from '../../db/backlog.js';
import { deleteTasksByWorkspace, getTask, listRecentWorkspaces, listTasksByWorkspace } from '../../db/tasks.js';
import { cleanupWorkspaceWorktrees } from '../../orchestrator/worktree.js';
import { discoverWorkspaces } from '../../workspaces/discover.js';
import { checkDeletable, folderNameOf, githubUrlOf, moveToTrash } from '../../workspaces/remove.js';

/** "~/projects/app" form for display — full absolute paths are noisy in a list. */
function toDisplayPath(p: string): string {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

const deleteWorkspaceBodySchema = z.object({
  /** The folder name, typed back by the operator. */
  confirm: z.string().min(1),
});

export function registerWorkspaceRoutes(app: FastifyInstance): void {
  /**
   * Workspace pick-list for the task form: previously used paths + git repos
   * discovered under the home directory, so a path never has to be hunted
   * down and typed by hand. (Loopback-only, like the whole API — see
   * http/loopback.ts.)
   */
  app.get('/api/workspaces', async () => {
    const recent = listRecentWorkspaces().filter((p) => existsSync(join(p, '.git')));
    const recentSet = new Set(recent);
    const discovered = discoverWorkspaces().filter((w) => !recentSet.has(w.path));
    return {
      recent: recent.map((p) => ({ path: p, name: basename(p), display: toDisplayPath(p) })),
      discovered: discovered.map(({ path, name, display }) => ({ path, name, display })),
    };
  });

  /**
   * What deleting this task's workspace would actually destroy. The UI shows
   * this BEFORE offering the button, because the dangerous case is invisible
   * otherwise: follow-up tasks share their parent's folder, so removing one
   * row can take several tasks' results with it.
   */
  app.get('/api/tasks/:id/delete-info', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    const blocked = checkDeletable(task.workspacePath);
    const sharing = listTasksByWorkspace(task.workspacePath);
    return {
      workspacePath: task.workspacePath,
      folderName: folderNameOf(task.workspacePath),
      /** null = deletable; otherwise the reason it is refused outright. */
      blockedReason: blocked,
      /** Every task that would lose its result, including this one. */
      affectedTasks: sharing.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      githubUrl: githubUrlOf(task.workspacePath),
    };
  });

  /**
   * Moves the workspace to the Trash and clears the queue rows that pointed at
   * it. Requires the folder name typed back verbatim — this button destroys a
   * whole project, and it sits next to routine controls.
   */
  app.post('/api/tasks/:id/delete-workspace', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = deleteWorkspaceBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    const blocked = checkDeletable(task.workspacePath);
    if (blocked) return reply.code(400).send({ error: blocked });

    const expected = folderNameOf(task.workspacePath);
    if (parsed.data.confirm.trim() !== expected) {
      return reply.code(400).send({ error: `확인을 위해 폴더명 "${expected}"을 정확히 입력하세요` });
    }

    // Never delete a folder out from under a run that is mid-flight. Checked
    // directly against this workspace's own tasks rather than via the single
    // global findActiveRun() — M12 lets the scheduler run several workspaces
    // concurrently, so "some run somewhere is active" no longer means "THIS
    // workspace's run is active."
    const sharing = listTasksByWorkspace(task.workspacePath);
    if (sharing.some((t) => t.status === 'running')) {
      return reply.code(409).send({ error: '이 폴더에서 작업이 진행 중이에요 — 끝난 뒤에 삭제하세요' });
    }

    // Tasks that ran in their own git worktree (M55) have a directory beside
    // the folder; it has to go while the folder still exists, because git needs
    // the repo to remove it. One holding uncommitted work stays where it is.
    const keptWorktrees = cleanupWorkspaceWorktrees(task.workspacePath, '폴더 삭제')
      .filter((r) => r.status === 'kept')
      .map((r) => r.path);

    try {
      moveToTrash(task.workspacePath);
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }

    const removedTasks = deleteTasksByWorkspace(task.workspacePath);
    const removedBacklog = deleteBacklogByWorkspace(task.workspacePath);
    return { trashed: task.workspacePath, removedTasks, removedBacklog, keptWorktrees };
  });
}
