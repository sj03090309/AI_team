import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ATTACHMENT_BODY_LIMIT,
  DEFAULT_TASK_ENGINE,
  imageUploadsSchema,
  TASK_ENGINES,
  taskPrecheckRequestSchema,
  taskStatusSchema,
  type ArtifactType,
  type DiffPayload,
  type PrecheckWarning,
  type Task,
  type TaskEngine,
  type TaskStatus,
  type WsEvent,
} from '@aiteam/shared';
import {
  attachmentFile,
  attachmentsLandInRepo,
  decodeImageUploads,
  listAttachmentsByTask,
  saveTaskAttachments,
  withAttachments,
  type DecodedImage,
} from '../../attachments/index.js';
import { config } from '../../config.js';
import { listArtifactsByRun } from '../../db/artifacts.js';
import {
  getRun,
  getRunsByIds,
  updateRunLastPauseReason,
  updateRunStatus,
  updateRunTokenBudget,
} from '../../db/runs.js';
import {
  deleteTask,
  getTask,
  getTaskWorkHead,
  getTaskWorktreePath,
  insertTask,
  listBlockedTaskIds,
  listTasks,
  listTasksByWorkspace,
  setTaskIsolatedReason,
  setTaskWorkBranch,
  updateTask,
} from '../../db/tasks.js';
import { cancelRun } from '../../engine/cancellation.js';
import { buildFollowUpPrompt, followUpRequestOf } from '../../orchestrator/followup.js';
import { publishRun } from '../../orchestrator/pipeline.js';
import { grantOwnerRetry } from '../../orchestrator/rework.js';
import { cleanupWorktreePath } from '../../orchestrator/worktree.js';
import { resolvePreset } from '../../presets/index.js';
import { precheckRequest, previewTask } from '../../presets/precheck.js';
import { githubEnabled } from '../../git/github.js';
import { codexStatus } from '../../engine/codex-agent.js';
import { claudeCodeStatus } from '../../engine/login-status.js';
import { broadcast } from '../../ws/hub.js';
import { validateWorkspacePath } from './shared.js';

/** The slice of a run the queue renders — see GET /api/tasks. */
interface RunBrief {
  prNumber: number | null;
  prUrl: string | null;
  prMergedAt: string | null;
  lastPauseReason: string | null;
  /** Who is working on it right now (M50) — several folders can run at once. */
  currentStage: string | null;
}

/** Artifact types whose payload is a git diff, newest last within a run. */
const CODE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework', 'test-fix']);

/**
 * Statuses a task can be put back in the queue from (M40).
 *
 * Named here because three places used to answer this question separately —
 * the queue's button, the assistant's proposal validator, and this route — and
 * they disagreed. The two that only *offer* the action listed 'needs-review';
 * the one that actually *performs* it did not, so the button existed and did
 * nothing. Whoever adds the next status should have exactly one line to change.
 *
 * 'completed' stays out: "여기에 더 만들기" is the door for finished work.
 */
const RETRYABLE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'failed',
  'cancelled',
  'needs-review',
]);

const createTaskBodySchema = z.object({
  title: z.string().optional(),
  prompt: z.string().min(1, 'prompt is required'),
  preset: z.string().optional(),
  workspacePath: z.string().min(1, 'workspacePath is required'),
  priority: z.number().optional(),
  /** Claude Code or Codex; Codex when omitted. */
  engine: z.enum(TASK_ENGINES).optional(),
  /** M55: run in its own git worktree, beside other work in the same repo. */
  isolated: z.boolean().optional(),
  /** M55-④: stop after the planner's spec and wait for the owner's OK. */
  planFirst: z.boolean().optional(),
  /** M59 혼자 빠르게: one engineer, nothing else. */
  solo: z.boolean().optional(),
  /** M59 사진 첨부: up to five pictures, base64. */
  images: imageUploadsSchema.optional(),
});

/**
 * Checks the pictures of a request that brings some (M59 사진 첨부), or says
 * in plain words why they can't go: not a picture, too big, too many, or the
 * server's picture folder would sit where git commits it.
 */
function checkImages(
  uploads: z.infer<typeof imageUploadsSchema> | undefined,
  workspacePath: string,
): { ok: true; images: DecodedImage[] } | { ok: false; error: string } {
  if (!uploads || uploads.length === 0) return { ok: true, images: [] };
  const decoded = decodeImageUploads(uploads);
  if (!decoded.ok) return decoded;
  if (attachmentsLandInRepo(workspacePath)) {
    return {
      ok: false,
      error: '사진을 둘 서버 폴더가 이 작업 폴더(저장소) 안에 있어서 붙일 수 없어요. DB_PATH를 저장소 밖으로 옮긴 뒤 다시 시도해 주세요.',
    };
  }
  return decoded;
}

/** The words the owner reads when a request brought pictures where they don't go yet. */
const IMAGES_ONE_TASK_ONLY = '사진은 한 번에 하나씩 맡길 때만 붙일 수 있어요. “한 줄에 하나씩”을 끄고 다시 보내 주세요.';

/**
 * Refuses Codex work while Codex can't take it (not installed, not signed in,
 * or signed in with a billed API key) — said at submit time, while the owner
 * is still at the keyboard, not as a failure at 3am.
 */
async function engineError(engine: TaskEngine | undefined): Promise<string | null> {
  // The existing fake-engine test mode cannot reach a real model session.
  if (process.env.AITEAM_TEST_FAKE_ENGINE === '1') return null;
  return (engine ?? DEFAULT_TASK_ENGINE) === 'codex' ? (await codexStatus()).reason : (await claudeCodeStatus()).reason;
}

const followUpBodySchema = z.object({
  prompt: z.string().min(1, '추가할 내용을 입력하세요'),
  title: z.string().optional(),
  /** M59 사진 첨부: new pictures for this follow-up. */
  images: imageUploadsSchema.optional(),
  /** M59: carry the earlier task's pictures over (default) — false leaves them behind. */
  inheritImages: z.boolean().optional(),
});

const updateTaskBodySchema = z.object({
  title: z.string().optional(),
  priority: z.number().optional(),
  position: z.number().optional(),
  status: taskStatusSchema.optional(),
  /**
   * Editable only while the task is still 'pending' — see the PATCH handler.
   * Once a run has started, the prompt is already baked into the artifacts and
   * git history it produced, so changing it would make the record lie.
   */
  prompt: z.string().min(1).optional(),
  /** M55: like the prompt, only while the task is still 'pending' — once it has a worktree (or has run in the shared folder) the choice is made. */
  isolated: z.boolean().optional(),
  /** Like `prompt`, only while the task is still 'pending' (M55-④) — see the PATCH handler. */
  planFirst: z.boolean().optional(),
  /** Like `planFirst`, only while the task is still 'pending' (M59). */
  solo: z.boolean().optional(),
});

/** Several tasks queued from one paste — see POST /api/tasks/batch. */
const batchTaskBodySchema = z.object({
  prompts: z.array(z.string().min(1)).min(1, '적어도 한 줄은 필요해요').max(50),
  workspacePath: z.string().min(1, 'workspacePath is required'),
  preset: z.string().optional(),
  engine: z.enum(TASK_ENGINES).optional(),
  isolated: z.boolean().optional(),
  planFirst: z.boolean().optional(),
  solo: z.boolean().optional(),
});

/**
 * What a follow-up's title starts with: the parent's title, or — since most
 * tasks are queued without one — the start of what was asked, so the new row
 * still says which work it continues instead of a bare "이전 작업".
 */
export function followUpTitleBase(parent: Task): string {
  if (parent.title.trim()) return parent.title.trim();
  const firstLine = parent.prompt.trim().split('\n')[0] ?? '';
  const short = firstLine.length > 40 ? `${firstLine.slice(0, 40).trimEnd()}…` : firstLine;
  return short || '이전 작업';
}

/**
 * True when the folder has a task queued after `parent` — follow-up context
 * built from an older result would describe code that has since moved on.
 */
export function hasNewerTaskInFolder(parent: Task): boolean {
  return listTasksByWorkspace(parent.workspacePath).some((task) => task.position > parent.position);
}

/** A separate-workspace result that is not in the owner's folder yet (no PR merge, no 내 폴더에 반영). */
function continuesParentBranch(parent: Task): boolean {
  if (!parent.workBranch || !getTaskWorkHead(parent.id)) return false;
  const run = parent.runId ? getRun(parent.runId) : undefined;
  return run != null && !run.prMergedAt;
}

/**
 * Queues a follow-up on top of `parent` — the 이어서 작업 path, also used by
 * the owner's line-comment review (M56-②): the earlier request, its files and
 * the last verdict are prepended; same folder, same engine, preset auto.
 * Callers check the status, the newer-task guard and the folder first.
 *
 * The new words are kept apart as `request` (M59): the team is sized on them,
 * not on the context in front — and the submit-time check reads them too,
 * unless the caller already checked the owner's own words (`precheck`).
 */
export function queueFollowUpTask(
  parent: Task,
  request: string,
  title: string,
  opts: {
    solo?: boolean;
    precheck?: PrecheckWarning[];
    /** M59: pictures sent with the follow-up (already checked). */
    images?: DecodedImage[];
    /** M59: carry the parent's pictures over — on unless said otherwise, since the work continues. */
    inheritImages?: boolean;
  } = {},
): Task {
  const inserted = insertTask({
    id: randomUUID(),
    title,
    prompt: buildFollowUpPrompt(parent, request),
    request,
    preset: 'auto',
    workspacePath: parent.workspacePath,
    parentTaskId: parent.id,
    // Continue on the same engine the earlier work was done with.
    engine: parent.engine,
    // M59-E: and in the same kind of place — a separate workspace stays one.
    isolated: parent.isolated === true,
    solo: opts.solo,
    precheck: opts.precheck ?? precheckRequest(request, { engine: parent.engine, workspacePath: parent.workspacePath }),
  });
  // Synchronous with the insert, so the scheduler never sees the task without
  // its pictures; a failed write takes the task back out.
  try {
    saveTaskAttachments(inserted.id, {
      images: opts.images,
      inheritFrom: opts.inheritImages === false ? null : parent.id,
    });
  } catch (err) {
    deleteTask(inserted.id);
    throw err;
  }
  // M59-E: the earlier result is still only on its branch, not in the folder —
  // go on from there (the scheduler picks the exact start), so the follow-up
  // builds on that result and 내 폴더에 반영 on it brings both in.
  if (continuesParentBranch(parent)) {
    setTaskWorkBranch(inserted.id, parent.workBranch!);
    setTaskIsolatedReason(inserted.id, 'parent');
  }
  const task = getTask(inserted.id) ?? inserted;

  broadcast({
    type: 'task-queued',
    taskId: task.id,
    title: task.title,
    status: task.status,
    createdAt: task.createdAt,
  });
  return withAttachments(task);
}

/**
 * Marks a 봐주세요 task completed as it is and, when the folder has a GitHub
 * origin, opens its PR — the body of POST /api/tasks/:id/accept (M46), also
 * used when the owner reviews the code line by line (M56-②). The status flips
 * before the first await, so a caller's synchronous checks stay atomic.
 */
export async function acceptAsIs(task: Task): Promise<{ prUrl: string | null; publishError: string | null }> {
  const updated = updateTask(task.id, { status: 'completed' });
  broadcast({ type: 'task-updated', taskId: task.id, status: 'completed', updatedAt: updated!.updatedAt });

  let prUrl: string | null = null;
  let publishError: string | null = null;
  const run = task.runId ? getRun(task.runId) : undefined;
  if (run && !run.prNumber && githubEnabled()) {
    const artifacts = listArtifactsByRun(run.id);
    // The newest code stage that actually changed something — an empty one
    // would publish the folder's existing tip as a duplicate PR.
    const code = [...artifacts]
      .reverse()
      .find((a) => CODE_ARTIFACT_TYPES.has(a.type) && ((a.payload as DiffPayload).filesChanged?.length ?? 0) > 0);
    const review = [...artifacts].reverse().find((a) => a.type === 'review');
    const commit = (code?.payload as DiffPayload | undefined)?.commitSha;
    if (code && commit) {
      try {
        prUrl = await publishRun({
          runId: run.id,
          task: run.task,
          workspacePath: task.workspacePath,
          reviewText: (review?.payload as { summary?: string } | undefined)?.summary ?? '',
          commit,
          acceptedByOwner: true,
        });
      } catch (err) {
        publishError = `받아들였지만 GitHub에 올리지는 못했어요: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }
  return { prUrl, publishError };
}

export function registerTaskRoutes(app: FastifyInstance): void {
  // --- M7 task queue (pure CRUD — the scheduler drains it independently) ---

  // Pictures make this body far bigger than anything else the API takes (M59).
  app.post('/api/tasks', { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (request, reply) => {
    const parsed = createTaskBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    // 'auto' (the default) means the runner picks the pipeline itself from
    // the task text — the operator shouldn't have to know whether their ask
    // is a UI job, a backend job, or both. Stored as 'auto' so the scheduler
    // re-derives the same pipeline deterministically on resume.
    const presetName = parsed.data.preset ?? 'auto';
    if (presetName !== 'auto' && !resolvePreset(presetName)) {
      return reply.code(400).send({ error: `Unknown preset "${presetName}"` });
    }

    const workspaceError = validateWorkspacePath(parsed.data.workspacePath);
    if (workspaceError) {
      return reply.code(400).send({ error: workspaceError });
    }
    const unready = await engineError(parsed.data.engine);
    if (unready) return reply.code(400).send({ error: unready });
    const images = checkImages(parsed.data.images, parsed.data.workspacePath);
    if (!images.ok) return reply.code(400).send({ error: images.error });

    const task = insertTask({
      id: randomUUID(),
      title: parsed.data.title,
      prompt: parsed.data.prompt,
      preset: presetName,
      workspacePath: parsed.data.workspacePath,
      priority: parsed.data.priority,
      engine: parsed.data.engine,
      isolated: parsed.data.isolated,
      planFirst: parsed.data.planFirst,
      solo: parsed.data.solo,
      // Recorded either way (M59): the card already asked the owner, and the
      // task's page keeps showing what was flagged.
      precheck: precheckRequest(parsed.data.prompt, {
        engine: parsed.data.engine,
        workspacePath: parsed.data.workspacePath,
      }),
    });
    // Written in the same tick as the insert: the scheduler can't pick the
    // task up between the two, and a failed write takes the task back out.
    let attachments: Task['attachments'];
    try {
      attachments = saveTaskAttachments(task.id, { images: images.images });
    } catch (err) {
      deleteTask(task.id);
      request.log.error(err, 'saving task attachments failed');
      return reply.code(500).send({ error: '사진을 저장하지 못해 작업을 맡기지 않았어요. 잠시 뒤 다시 시도해 주세요.' });
    }

    const event: WsEvent = {
      type: 'task-queued',
      taskId: task.id,
      title: task.title,
      status: task.status,
      createdAt: task.createdAt,
    };
    broadcast(event);

    return reply.code(201).send(attachments.length > 0 ? { ...task, attachments } : task);
  });

  /**
   * Queues several tasks from one paste — a line per task (M15).
   *
   * The overnight use this tool is built for means lining up a handful of jobs
   * before bed, and doing that one textarea submit at a time is the single
   * most repetitive thing in the UI. Order is preserved: insertTask() appends
   * at the end of the queue, so the first line runs first.
   *
   * Validated once up front rather than per row — a half-queued batch, where
   * some lines landed and some didn't, is worse than a clean rejection.
   */
  app.post('/api/tasks/batch', async (request, reply) => {
    // One picture set can't be split across lines (M59).
    if (Array.isArray((request.body as { images?: unknown } | null)?.images)) {
      return reply.code(400).send({ error: IMAGES_ONE_TASK_ONLY });
    }
    const parsed = batchTaskBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    const presetName = parsed.data.preset ?? 'auto';
    if (presetName !== 'auto' && !resolvePreset(presetName)) {
      return reply.code(400).send({ error: `Unknown preset "${presetName}"` });
    }

    const workspaceError = validateWorkspacePath(parsed.data.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });
    const unready = await engineError(parsed.data.engine);
    if (unready) return reply.code(400).send({ error: unready });

    const prompts = parsed.data.prompts.map((p) => p.trim()).filter(Boolean);
    if (prompts.length === 0) {
      return reply.code(400).send({ error: '내용이 있는 줄이 하나도 없어요' });
    }

    const created = prompts.map((prompt) =>
      insertTask({
        id: randomUUID(),
        prompt,
        preset: presetName,
        workspacePath: parsed.data.workspacePath,
        engine: parsed.data.engine,
        isolated: parsed.data.isolated,
        planFirst: parsed.data.planFirst,
        solo: parsed.data.solo,
        precheck: precheckRequest(prompt, { engine: parsed.data.engine, workspacePath: parsed.data.workspacePath }),
      }),
    );

    for (const task of created) {
      broadcast({
        type: 'task-queued',
        taskId: task.id,
        title: task.title,
        status: task.status,
        createdAt: task.createdAt,
      });
    }

    return reply.code(201).send({ tasks: created });
  });

  app.get('/api/tasks', async () => {
    // `blocked` is derived, not stored: it is simply "something earlier in this
    // folder failed", which changes the moment that failure is retried or
    // removed. Storing it would mean keeping a second copy of the truth in
    // sync with the first. See db/tasks.listBlockedTaskIds.
    const blocked = listBlockedTaskIds();
    // With each task's pictures (M59), read in one query for the whole list.
    const byTask = listAttachmentsByTask();
    const tasks = listTasks().map((t) => withAttachments(t, byTask));
    // What the queue shows about each task's run — its PR and why it stopped —
    // in the same response (M47). The dashboard used to ask for every run
    // separately, one request per finished task on every load.
    const runs: Record<string, RunBrief> = {};
    for (const [id, run] of getRunsByIds(tasks.map((t) => t.runId).filter((id): id is string => id != null))) {
      runs[id] = {
        prNumber: run.prNumber,
        prUrl: run.prUrl,
        prMergedAt: run.prMergedAt,
        lastPauseReason: run.lastPauseReason,
        currentStage: run.currentStage,
      };
    }
    return { tasks, blockedTaskIds: [...blocked], runs };
  });

  /**
   * 제출 전 점검 (M59): which teammates will work on it and what the team
   * cannot do, for the new-task card to show while the owner is still typing.
   * The same planner the scheduler runs (planForTask), so the preview is the
   * team that actually runs; the warnings never block — they ask.
   */
  app.post('/api/tasks/precheck', async (request, reply) => {
    const parsed = taskPrecheckRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request body', issues: parsed.error.issues });
    }
    return previewTask(parsed.data);
  });

  /**
   * "이어서 작업": add a new feature on top of a finished task's result.
   *
   * The workspace still holds the code, but a bare prompt like "알림 기능도
   * 넣어줘" reads as a fresh project — so the previous request, the files it
   * produced, and the last review verdict are prepended as context. Runs in
   * the same workspace, and links back via parentTaskId.
   */
  app.post('/api/tasks/:id/follow-up', { bodyLimit: ATTACHMENT_BODY_LIMIT }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = followUpBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    const parent = getTask(id);
    if (!parent) return reply.code(404).send({ error: `Task "${id}" not found` });
    if (parent.status !== 'completed') {
      return reply.code(409).send({ error: '끝난 작업에서만 이어서 만들 수 있어요. 현재 작업이 끝난 뒤 다시 확인해 주세요.' });
    }
    if (hasNewerTaskInFolder(parent)) {
      return reply.code(409).send({ error: '이 폴더에 더 최근 작업이 있어요. 목록을 새로 확인하고 마지막으로 끝난 작업에서 이어서 만들어 주세요.' });
    }

    const workspaceError = validateWorkspacePath(parent.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const images = checkImages(parsed.data.images, parent.workspacePath);
    if (!images.ok) return reply.code(400).send({ error: images.error });

    let task: Task;
    try {
      task = queueFollowUpTask(parent, parsed.data.prompt, parsed.data.title?.trim() || `${followUpTitleBase(parent)} — 이어서`, {
        images: images.images,
        inheritImages: parsed.data.inheritImages,
      });
    } catch (err) {
      request.log.error(err, 'queueing follow-up failed');
      return reply.code(500).send({ error: '사진을 저장하지 못해 이어서 맡기지 않았어요. 잠시 뒤 다시 시도해 주세요.' });
    }
    return reply.code(201).send(task);
  });

  /**
   * One attached picture (M59), with the type the server read from its bytes.
   * Behind the same loopback/origin guards as every /api route.
   */
  app.get('/api/tasks/:id/attachments/:index', async (request, reply) => {
    const { id, index } = request.params as { id: string; index: string };
    const file = /^\d{1,2}$/.test(index) ? attachmentFile(id, Number(index)) : null;
    if (!file) return reply.code(404).send({ error: '그런 사진은 없어요' });
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.path);
    } catch {
      return reply.code(404).send({ error: '사진 파일을 찾지 못했어요' });
    }
    return reply.type(file.mediaType).header('content-disposition', 'inline').send(bytes);
  });

  /**
   * Stops a task. M12 — nothing could interrupt a run once queued before this;
   * the only way to stop a wrong task was to kill the whole server process.
   *
   * - 'pending'/'paused': nothing is in flight, so this is a synchronous,
   *   immediate status flip.
   * - 'running': the in-flight agent session gets interrupted right away if
   *   one is actually registered (see engine/cancellation.ts), but the task
   *   row itself doesn't flip to 'cancelled' synchronously — interrupting a
   *   live SDK session isn't instant, and the pipeline is what finalizes the
   *   status once it observes the cancellation. A 'task-cancel-requested'
   *   broadcast fires immediately so the button can show "취소하는 중" without
   *   lying about whether it already stopped.
   */
  app.post('/api/tasks/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      return reply.code(400).send({ error: '이미 끝난 일이라 취소할 수 없어요' });
    }

    if (task.status === 'pending' || task.status === 'paused') {
      const updated = updateTask(id, { status: 'cancelled' });
      broadcast({
        type: 'task-updated',
        taskId: id,
        status: 'cancelled',
        updatedAt: updated!.updatedAt,
      });
      return { cancelled: true };
    }

    // 'running': ask the in-flight session to stop, if there is one registered
    // right now (there's a brief per-stage gap where none is — the pipeline
    // catches that case too, via the same cancellation registry).
    if (task.runId) cancelRun(task.runId);
    broadcast({
      type: 'task-cancel-requested',
      taskId: id,
      requestedAt: new Date().toISOString(),
    });
    return { cancelled: false, requested: true };
  });

  /**
   * Puts a stopped task back in the queue (M13).
   *
   * Before this the only way to react to a failure was to retype the whole
   * prompt as a new task — which also threw away every stage that HAD
   * succeeded. So a retry resumes the existing run rather than starting over:
   * the scheduler treats a 'paused' task that still has a runId as a resume
   * (see scheduler/runTask), and runPipeline skips every stage whose artifact
   * already exists. A run that died at the tech-lead step re-runs one stage,
   * not seven.
   *
   * Only for tasks that actually stopped. 'completed' is excluded on purpose —
   * "여기에 더 만들기" is the right door for finished work, and re-running a
   * finished pipeline would just spend tokens re-deriving what is already
   * committed.
   *
   * 'needs-review' belongs here too (M40). M17 added that status for work the
   * tech lead rejected, the queue and the assistant both offer 다시 시도 on it
   * — and this route kept answering 400. The button was there, the click did
   * nothing, and the only trace was a status code in the log. Rejected work is
   * exactly what a retry is for: the rework stage re-runs, every approved
   * stage before it is skipped on its existing artifact.
   */
  app.post('/api/tasks/:id/retry', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });

    if (!RETRYABLE_TASK_STATUSES.has(task.status)) {
      return reply.code(400).send({ error: '멈춘 일이나 봐달라고 한 일만 다시 시도할 수 있어요' });
    }

    // The folder can be gone (결과물 삭제) or renamed since the run stopped;
    // requeueing onto a missing path would just fail again at the first stage.
    const workspaceError = validateWorkspacePath(task.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const run = task.runId ? getRun(task.runId) : undefined;

    if (run) {
      // A run stopped by the runaway-budget guard is already over its cap, so
      // resuming it as-is would trip that same check on the first stage and
      // fail instantly. Retrying is an explicit "spend more on this", so grant
      // fresh headroom on top of what was already spent instead of zeroing the
      // usage counter (which would lose real accounting).
      if (run.tokensUsed >= run.tokenBudget) {
        updateRunTokenBudget(run.id, run.tokensUsed + config.defaultTokenBudget);
      }

      // Same reasoning, applied to the rework budget (M44). A rejected task
      // whose one rework pass is already spent has every artifact on disk, so
      // a resume skips every stage and lands back on 봐주세요 in two seconds —
      // the button answers 200 and nothing happens. The one-pass cap is there
      // to stop the pipeline ping-ponging on its own overnight; a person
      // clicking 다시 시도 is not that loop, it is someone deciding to spend
      // more. Give the engineer another turn at the reviewer's findings.
      //
      // M61: as one more pass on top of the last one, not a replacement. This
      // used to delete the previous rework, so every retry redid the fix from
      // zero (and the 바뀐 코드 view lost it). Now the rework and every finished
      // stage stay; the run resumes at the first thing not done — the review a
      // finished fix never got, or the extra pass granted here.
      if (task.status === 'needs-review') {
        grantOwnerRetry(run.id);
      }

      updateRunLastPauseReason(run.id, null);
      updateRunStatus(run.id, 'paused');
    }

    // 'paused' + a runId is the resume signal; without a run row (the task
    // failed before one existed, e.g. an unknown preset) it starts clean.
    const updated = updateTask(id, {
      status: 'paused',
      runId: run ? task.runId : null,
    });

    broadcast({
      type: 'task-updated',
      taskId: id,
      status: updated!.status,
      updatedAt: updated!.updatedAt,
    });
    return { retrying: true, resumedRunId: run?.id ?? null };
  });

  /**
   * "이대로 괜찮아요" — the owner accepts a 봐주세요 task as it is (M46).
   *
   * A rejected review used to leave exactly two doors: spend more tokens on a
   * retry, or delete the row. But a lot of 조건부 승인 verdicts are a list of
   * [사소] nits on work that is otherwise done (one real case: 84 tests
   * passing, every acceptance criterion met, one CSS class name) — the owner
   * reading that should be able to say "fine" and move on.
   *
   * Since the pipeline only publishes approved work, this is also where a
   * rejected run gets its PR, when the folder has a GitHub origin. Publishing
   * is best-effort: the task is accepted either way, and a push failure comes
   * back as a message rather than undoing the owner's decision.
   */
  app.post('/api/tasks/:id/accept', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = getTask(id);
    if (!task) return reply.code(404).send({ error: `Task "${id}" not found` });
    if (task.status !== 'needs-review') {
      return reply.code(400).send({ error: '확인이 필요하다고 표시된 일(봐주세요)만 이대로 받아들일 수 있어요' });
    }

    const { prUrl, publishError } = await acceptAsIs(task);
    return { accepted: true, prUrl, publishError };
  });

  app.patch('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateTaskBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    // Rewriting the prompt of a task that has already run would leave the
    // stored request describing something other than what the artifacts and
    // git commits actually came from. Only work that hasn't started is safe
    // to reword.
    let rejudged: { request: string | null; precheck: PrecheckWarning[] } | undefined;
    if (
      parsed.data.prompt !== undefined ||
      parsed.data.isolated !== undefined ||
      parsed.data.planFirst !== undefined ||
      parsed.data.solo !== undefined
    ) {
      const existing = getTask(id);
      if (!existing) return reply.code(404).send({ error: `Task "${id}" not found` });
      if (existing.status !== 'pending') {
        // planFirst is read when the planner finishes — switching it on a task
        // that already started would either do nothing or stop it mid-way.
        return reply.code(400).send({
          error:
            parsed.data.prompt !== undefined
              ? '아직 시작하지 않은 일만 내용을 고칠 수 있어요'
              : parsed.data.isolated !== undefined
                ? '아직 시작하지 않은 일만 따로 떼어 할지 바꿀 수 있어요'
                : parsed.data.solo !== undefined
                  ? '아직 시작하지 않은 일만 혼자 빠르게 할지 바꿀 수 있어요'
                  : '아직 시작하지 않은 일만 계획 확인 여부를 바꿀 수 있어요',
        });
      }
      // Reworded (M59): judge the new wording. A follow-up's edit box shows the
      // whole prompt, context included — its own words are still the part after
      // the "이번에 추가로" heading; with that heading gone the whole text is the request.
      if (parsed.data.prompt !== undefined) {
        const request = existing.request != null ? followUpRequestOf(parsed.data.prompt) : null;
        rejudged = {
          request,
          precheck: precheckRequest(request ?? parsed.data.prompt, {
            engine: existing.engine,
            workspacePath: existing.workspacePath,
          }),
        };
      }
    }

    const updatedTask = updateTask(id, { ...parsed.data, ...rejudged });
    if (!updatedTask) {
      return reply.code(404).send({ error: `Task "${id}" not found` });
    }
    // M59-E: switched to the folder itself — no branch to continue on, nothing to 반영.
    if (parsed.data.isolated === false) {
      setTaskWorkBranch(id, null);
      setTaskIsolatedReason(id, null);
    }
    const task = getTask(id) ?? updatedTask;

    const event: WsEvent = {
      type: 'task-updated',
      taskId: task.id,
      status: task.status,
      updatedAt: task.updatedAt,
    };
    broadcast(event);

    return task;
  });

  app.delete('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    // Read the row before it's gone: the broadcast needs its last status, and
    // the event schema requires one.
    const existing = getTask(id);
    // A running task still has a pipeline writing to it. Removing the row out
    // from under it left the scheduler updating a task that no longer exists
    // and the agents still working in the folder, with nothing on screen.
    if (existing?.status === 'running') {
      return reply.code(409).send({ error: '진행 중인 일은 먼저 취소한 뒤에 지울 수 있어요' });
    }
    // Read before the row is gone — the path lives on it.
    const worktreePath = getTaskWorktreePath(id);
    const deleted = deleteTask(id);
    if (!deleted) {
      return reply.code(404).send({ error: `Task "${id}" not found` });
    }
    // An isolated task's git worktree goes with it — unless it holds work that
    // was never committed, which is left where it is and logged.
    if (existing) cleanupWorktreePath(existing.workspacePath, worktreePath, '작업 삭제');

    // Every other mutation announces itself, but this one used to delete
    // silently — so a second open tab (or a phone left on the dashboard) kept
    // showing the removed row until some unrelated event forced a refetch.
    // 'task-updated' is the right carrier: every client handles it by
    // refetching the list, which is exactly the correction needed here.
    broadcast({
      type: 'task-updated',
      taskId: id,
      status: existing?.status ?? 'failed',
      updatedAt: new Date().toISOString(),
    });
    return reply.code(204).send();
  });
}
