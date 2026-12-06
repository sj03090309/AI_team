import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_TASK_ENGINE,
  TASK_ENGINES,
  taskStatusSchema,
  type ArtifactType,
  type DiffPayload,
  type TaskEngine,
  type TaskStatus,
  type WsEvent,
} from '@aiteam/shared';
import { config, getGithubToken, reloadOAuthToken } from '../config.js';
import { clearReworkArtifact, listArtifactsByRun } from '../db/artifacts.js';
import {
  deleteBacklogByWorkspace,
  dismissOpenBacklog,
  getBacklogItem,
  listBacklog,
  updateBacklogStatus,
} from '../db/backlog.js';
import { listLedgerByRun } from '../db/ledger.js';
import { rolloverWindowIfElapsed } from '../db/quota.js';
import {
  findActiveRun,
  getRun,
  getRunsByIds,
  markRunPrMerged,
  updateRunLastPauseReason,
  updateRunStatus,
  updateRunTokenBudget,
} from '../db/runs.js';
import {
  deleteTask,
  deleteTasksByWorkspace,
  getTask,
  getTaskByRunId,
  insertTask,
  listBlockedTaskIds,
  listRecentWorkspaces,
  listTasks,
  listTasksByWorkspace,
  updateTask,
} from '../db/tasks.js';
import { cancelRun } from '../engine/cancellation.js';
import { buildFollowUpPrompt } from '../orchestrator/followup.js';
import { createRun, publishRun, runPipeline } from '../orchestrator/pipeline.js';
import { featureDevPreset } from '../presets/feature-dev.js';
import { planTask } from '../presets/compose.js';
import { listPresets, resolvePreset } from '../presets/index.js';
import { getOwnerPrinciples, saveOwnerPrinciples } from '../owner/profile.js';
import { getLessons } from '../owner/lessons.js';
import { listAllTrends } from '../owner/trends.js';
import { buildBriefing } from '../briefing/index.js';
import { askAssistant } from '../assistant/index.js';
import {
  deleteBranch,
  githubEnabled,
  isPullRequestMerged,
  mergePullRequest,
  parseOrigin,
} from '../git/github.js';
import { discoverWorkspaces } from '../workspaces/discover.js';
import { checkDeletable, folderNameOf, githubUrlOf, moveToTrash } from '../workspaces/remove.js';
import { getAuthHalt, resumeAfterAuthFix } from '../scheduler/index.js';
import { codexStatus } from '../engine/codex-agent.js';
import { claudeCodeStatus } from '../engine/login-status.js';
import { getQuotaState } from '../db/quota.js';
import { diskState } from '../power/disk.js';
import { broadcast } from '../ws/hub.js';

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
const CODE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework']);

const createRunBodySchema = z.object({
  task: z.string().min(1, 'task is required'),
  preset: z.string().optional(),
  tokenBudget: z.number().positive().optional(),
  // No costBudgetUsd: dollar-budget halting was removed in M6 (this runs on a
  // subscription, so there is no per-token charge to cap) and the column only
  // survives because it is NOT NULL — see orchestrator/pipeline.createRun.
  // Accepting the field here advertised a knob that silently did nothing.
});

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
});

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

/** "~/projects/app" form for display — full absolute paths are noisy in a list. */
function toDisplayPath(p: string): string {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

/**
 * A task's workspacePath is where unattended agents will write files and where
 * every stage runs `git add -A && git commit`. A typo'd path used to be
 * accepted silently and either crashed deep inside the pipeline or — worse —
 * pointed the agents at a real project and swallowed the user's uncommitted
 * work into an agent commit. Validate up front, at submit time, when the
 * human is still around to read the error.
 */
function validateWorkspacePath(p: string): string | null {
  if (!isAbsolute(p)) return '작업 폴더는 절대경로여야 해요 (예: /Users/me/my-project)';
  const abs = resolve(p);
  if (!existsSync(abs)) return `폴더가 존재하지 않아요: ${abs}`;
  if (!statSync(abs).isDirectory()) return `폴더가 아니라 파일이에요: ${abs}`;

  const home = homedir();
  // Never the filesystem root, the home directory itself, or any ancestor of
  // home — `git add -A` there would sweep up the user's entire life.
  const relFromWs = relative(abs, home);
  const homeInsideWs = relFromWs === '' || (!relFromWs.startsWith('..') && !isAbsolute(relFromWs));
  if (abs === '/' || homeInsideWs) {
    return '홈 디렉터리나 그 상위 폴더는 작업 폴더로 쓸 수 없어요 — 프로젝트 폴더를 지정하세요';
  }

  if (!existsSync(join(abs, '.git'))) {
    return `git 저장소가 아니에요: ${abs} — 해당 폴더에서 "git init" 후 다시 등록하세요 (git 이력이 진행상황 저장소예요)`;
  }
  return null;
}

const deleteWorkspaceBodySchema = z.object({
  /** The folder name, typed back by the operator. */
  confirm: z.string().min(1),
});

const followUpBodySchema = z.object({
  prompt: z.string().min(1, '추가할 내용을 입력하세요'),
  title: z.string().optional(),
});

const ownerProfileSchema = z.object({
  principles: z
    .array(
      z.object({
        title: z.string().min(1),
        rule: z.string().min(1),
        evidence: z.string().default(''),
      }),
    )
    .min(1, '원칙은 최소 1개 필요해요'),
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
});

/**
 * One question for the assistant, plus enough thread to follow along.
 *
 * Every field is bounded, including each turn of the thread (M22). The count
 * was capped but the size was not, and the thread is replayed into the prompt
 * on every turn — so twenty unbounded strings meant one client could make a
 * single question cost arbitrarily much of the window the queue runs on.
 */
const askBodySchema = z.object({
  message: z.string().min(1, '무엇을 물어볼지 적어주세요').max(2000),
  history: z
    .array(z.object({ role: z.enum(['you', 'assistant']), text: z.string().max(2000) }))
    .max(20)
    .optional(),
});

/** Several tasks queued from one paste — see POST /api/tasks/batch. */
const batchTaskBodySchema = z.object({
  prompts: z.array(z.string().min(1)).min(1, '적어도 한 줄은 필요해요').max(50),
  workspacePath: z.string().min(1, 'workspacePath is required'),
  preset: z.string().optional(),
  engine: z.enum(TASK_ENGINES).optional(),
});

/**
 * Registers all HTTP routes on the given fastify instance.
 *
 * POST /api/runs's MVP concurrency policy (only one run 'queued'/'running' at
 * a time, 409 otherwise) is unchanged from M4 — this legacy manual-trigger
 * path (always targets the single fixed config.workspacePath, no task row)
 * never moved into the task queue. Since M12 the scheduler itself no longer
 * shares this exact check — it now runs up to config.maxConcurrentRuns
 * DISTINCT workspaces at once via its own in-memory tracking (see
 * scheduler/index.ts) — but findActiveRun() still returns non-undefined
 * whenever ANY workspace is active queue-side, so this endpoint conservatively
 * stays blocked during that window too. That's stricter than strictly
 * necessary but safe, and fine for a path the current UI doesn't even call.
 */
export function registerHttpRoutes(app: FastifyInstance): void {
  app.get('/api/presets', async () => {
    return {
      presets: listPresets().map((preset) => ({
        name: preset.name,
        stages: preset.stages.map((stage) => ({
          stage: stage.stage,
          consumes: stage.consumes,
          produces: stage.produces,
        })),
      })),
    };
  });

  app.post('/api/runs', async (request, reply) => {
    const parsed = createRunBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }

    const { task, tokenBudget } = parsed.data;
    const presetName = parsed.data.preset ?? featureDevPreset.name;
    const preset = resolvePreset(presetName);
    if (!preset) {
      return reply.code(400).send({ error: `Unknown preset "${presetName}"` });
    }

    const activeRun = findActiveRun();
    if (activeRun) {
      return reply.code(409).send({
        error: 'A run is already in progress',
        runId: activeRun.id,
        status: activeRun.status,
      });
    }

    // Create the run row synchronously (better-sqlite3 has no async gap) so
    // we can return its id immediately, then start the pipeline in the
    // background — do NOT await it here.
    const run = createRun({ task, preset, tokenBudget });

    // This direct-trigger path still targets the single configured
    // workspace (config.workspacePath) — task-queue runs (POST /api/tasks)
    // instead pin their own workspace_path per task, see scheduler/index.ts.
    void runPipeline({
      runId: run.id,
      task,
      preset,
      workspacePath: config.workspacePath,
      onEvent: broadcast,
    }).catch((err: unknown) => {
      // Safety net: runPipeline already handles expected failures internally
      // (parse failure, budget halt) by updating run status and emitting an
      // event. This only fires on a genuinely unexpected throw, so the
      // server never crashes and the run never gets stuck in 'running'.
      app.log.error(err, `runPipeline threw unexpectedly for run ${run.id}`);
      updateRunStatus(run.id, 'failed');
      const event: WsEvent = {
        type: 'run-completed',
        runId: run.id,
        status: 'failed',
        completedAt: new Date().toISOString(),
      };
      broadcast(event);
    });

    return reply.code(201).send({ runId: run.id });
  });

  app.get('/api/runs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = getRun(id);
    if (!run) {
      return reply.code(404).send({ error: `Run "${id}" not found` });
    }
    return run;
  });

  app.get('/api/runs/:id/artifacts', async (request) => {
    const { id } = request.params as { id: string };
    return { artifacts: listArtifactsByRun(id) };
  });

  app.get('/api/runs/:id/ledger', async (request) => {
    const { id } = request.params as { id: string };
    return { ledger: listLedgerByRun(id) };
  });

  // --- M7 task queue (pure CRUD — the scheduler drains it independently) ---

  app.post('/api/tasks', async (request, reply) => {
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

    const task = insertTask({
      id: randomUUID(),
      title: parsed.data.title,
      prompt: parsed.data.prompt,
      preset: presetName,
      workspacePath: parsed.data.workspacePath,
      priority: parsed.data.priority,
      engine: parsed.data.engine,
    });

    const event: WsEvent = {
      type: 'task-queued',
      taskId: task.id,
      title: task.title,
      status: task.status,
      createdAt: task.createdAt,
    };
    broadcast(event);

    return reply.code(201).send(task);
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
    const tasks = listTasks();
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
   * Live preview of the pipeline 'auto' would build for a given prompt, so
   * the form can show which teammates will work on it before it's queued —
   * automatic shouldn't mean opaque.
   */
  app.post('/api/plan-preview', async (request, reply) => {
    const body = request.body as { prompt?: unknown };
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return reply.code(400).send({ error: 'prompt is required' });
    const plan = planTask(prompt);
    return {
      kind: plan.kind,
      size: plan.size,
      reason: plan.reason,
      stages: plan.preset.stages.map((s) => s.stage),
    };
  });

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
   * "이어서 작업": add a new feature on top of a finished task's result.
   *
   * The workspace still holds the code, but a bare prompt like "알림 기능도
   * 넣어줘" reads as a fresh project — so the previous request, the files it
   * produced, and the last review verdict are prepended as context. Runs in
   * the same workspace, and links back via parentTaskId.
   */
  app.post('/api/tasks/:id/follow-up', async (request, reply) => {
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
    if (listTasksByWorkspace(parent.workspacePath).some((task) => task.position > parent.position)) {
      return reply.code(409).send({ error: '이 폴더에 더 최근 작업이 있어요. 목록을 새로 확인하고 마지막으로 끝난 작업에서 이어서 만들어 주세요.' });
    }

    const workspaceError = validateWorkspacePath(parent.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const task = insertTask({
      id: randomUUID(),
      title: parsed.data.title?.trim() || `${parent.title || '이전 작업'} — 이어서`,
      prompt: buildFollowUpPrompt(parent, parsed.data.prompt),
      preset: 'auto',
      workspacePath: parent.workspacePath,
      parentTaskId: parent.id,
      // Continue on the same engine the earlier work was done with.
      engine: parent.engine,
    });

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
      if (task.status === 'needs-review') {
        clearReworkArtifact(run.id);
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
      return reply.code(400).send({ error: '팀장이 수정을 요구한 일(봐주세요)만 이대로 받아들일 수 있어요' });
    }

    const updated = updateTask(id, { status: 'completed' });
    broadcast({ type: 'task-updated', taskId: id, status: 'completed', updatedAt: updated!.updatedAt });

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
    return { accepted: true, prUrl, publishError };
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

    try {
      moveToTrash(task.workspacePath);
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }

    const removedTasks = deleteTasksByWorkspace(task.workspacePath);
    const removedBacklog = deleteBacklogByWorkspace(task.workspacePath);
    return { trashed: task.workspacePath, removedTasks, removedBacklog };
  });

  /**
   * One-click merge — "이제 올려줘".
   *
   * The pipeline only ever opens a PR; landing it on the default branch is an
   * explicit human action, and this is that action. Squash-merges the PR the
   * run created.
   */
  app.post('/api/runs/:id/merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const run = getRun(id);
    if (!run) return reply.code(404).send({ error: `Run "${id}" not found` });
    if (!run.prNumber) return reply.code(400).send({ error: '이 작업에는 올릴 PR이 없어요' });
    // Already landed. Answering success without touching GitHub keeps a double
    // click (or a stale tab) from turning into a second merge attempt on a
    // closed PR, which GitHub answers with an error the owner cannot act on.
    if (run.prMergedAt) return { merged: true, alreadyMerged: true, prUrl: run.prUrl };

    const token = getGithubToken();
    if (!token) return reply.code(400).send({ error: 'GITHUB_TOKEN이 설정되지 않았어요' });

    // The PR belongs to the workspace of the task that owns this run.
    const task = getTaskByRunId(id);
    if (!task) return reply.code(404).send({ error: '이 실행의 작업을 찾을 수 없어요' });
    const ref = parseOrigin(task.workspacePath);
    if (!ref) return reply.code(400).send({ error: 'GitHub 원격(origin)이 없어요' });

    // GitHub may already have it — either from a merge this app made before it
    // recorded them (M34), or from a merge done by hand in the browser. Either
    // way, attempting it again only produces an error the owner can't act on.
    if ((await isPullRequestMerged(ref, token, run.prNumber)) === true) {
      markRunPrMerged(id);
      // Tidy its branch here too (M49). A PR whose commits landed through
      // another PR is marked merged by GitHub itself, and this path used to
      // return before the cleanup below — so those aiteam/... branches stayed
      // on the remote forever.
      if (run.prBranch) await deleteBranch(ref, token, run.prBranch);
      return { merged: true, alreadyMerged: true, prUrl: run.prUrl };
    }

    try {
      await mergePullRequest(ref, token, run.prNumber, `[AI팀] ${run.task.split('\n')[0].slice(0, 60)}`);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }

    // Write it down before anything else can fail. Until M34 this route
    // recorded nothing at all, so the merge existed only on GitHub: refresh
    // the page and "이대로 반영하기" was back, asking the owner to do a thing
    // they had just done.
    markRunPrMerged(id);

    // Tidy up the branch this run pushed, now that its commits are on the
    // default branch. Best-effort inside deleteBranch() — the merge already
    // succeeded, so housekeeping must not turn it into an error response.
    if (run.prBranch) await deleteBranch(ref, token, run.prBranch);

    return { merged: true, prUrl: run.prUrl };
  });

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

  /**
   * What the team has learned so far, newest-and-most-repeated first.
   *
   * The self-growth loop had no window into it at all — lessons went into the
   * DB and silently into later prompts, so the one thing that makes this more
   * than a wrapper around Claude Code was invisible. The dashboard reads this.
   */
  /**
   * What each teammate concluded about their own field during idle time
   * (M16). Grouped by role, newest study first — see owner/trends.ts.
   */
  /**
   * "없는 동안 이런 일이 있었습니다" (M18). `since` is when the owner last
   * looked — the client keeps it, because "last looked" is a property of the
   * browser someone left open, not of the server.
   */
  app.get('/api/briefing', async (request) => {
    const { since } = request.query as { since?: string };
    const from = since && !Number.isNaN(Date.parse(since)) ? since : null;
    return buildBriefing(from);
  });

  /**
   * Ask the assistant something (M19). It answers from stored state and may
   * propose actions, but never performs them — the returned `actions` become
   * buttons the owner clicks, which then hit the ordinary write endpoints.
   */
  app.post('/api/ask', async (request, reply) => {
    const parsed = askBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }
    try {
      return await askAssistant(parsed.data.message, parsed.data.history ?? []);
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/trends', async () => {
    return { trends: listAllTrends() };
  });

  app.get('/api/lessons', async () => {
    const lessons = [...getLessons()].sort(
      (a, b) => b.hits - a.hits || b.at.localeCompare(a.at),
    );
    return { lessons };
  });

  // --- owner profile: what the CEO judges against ---

  app.get('/api/owner/profile', async () => {
    return { principles: getOwnerPrinciples() };
  });

  app.put('/api/owner/profile', async (request, reply) => {
    const parsed = ownerProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid request body', issues: parsed.error.issues });
    }
    saveOwnerPrinciples(parsed.data.principles);
    return { principles: getOwnerPrinciples() };
  });

  // --- M8: quota / sleep state (read-only snapshot for the dashboard) ---
  // Rolls the window over first, so the dashboard never shows a spent window
  // whose reset time has already passed (see db/quota.ts).
  app.get('/api/quota', async () => {
    const codex = getQuotaState('codex');
    return {
      ...rolloverWindowIfElapsed(),
      authHalt: getAuthHalt(),
      disk: diskState(),
      codex: { sleeping: codex.sleeping, sleepUntil: codex.sleepUntil, windowTokensUsed: codex.windowTokensUsed },
    };
  });

  /** Which coding agents can take work (M51) — the task form offers only these. */
  app.get('/api/engines', async (request) => {
    const refresh = (request.query as { refresh?: string }).refresh === '1';
    const [codex, claude] = await Promise.all([codexStatus(refresh), claudeCodeStatus(refresh)]);
    return {
      claude: { ready: claude.ready, reason: claude.reason, installed: claude.installed, login: claude.login },
      codex: { ready: codex.ready, reason: codex.reason, login: codex.login },
    };
  });

  /**
   * "다시 확인" after fixing an expired login (M46): re-reads the token from
   * .env and lets the queue move again, without a terminal restart.
   */
  app.post('/api/scheduler/resume', async () => {
    return resumeAfterAuthFix(reloadOAuthToken);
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
    if (parsed.data.prompt !== undefined) {
      const existing = getTask(id);
      if (!existing) return reply.code(404).send({ error: `Task "${id}" not found` });
      if (existing.status !== 'pending') {
        return reply.code(400).send({ error: '아직 시작하지 않은 일만 내용을 고칠 수 있어요' });
      }
    }

    const task = updateTask(id, parsed.data);
    if (!task) {
      return reply.code(404).send({ error: `Task "${id}" not found` });
    }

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
    const deleted = deleteTask(id);
    if (!deleted) {
      return reply.code(404).send({ error: `Task "${id}" not found` });
    }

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
