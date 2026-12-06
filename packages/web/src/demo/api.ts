import {
  TASK_ENGINES,
  checkWorkspaceSettings,
  formatReviewComments,
  reasonForDisplay,
  reviewCommentsRequestSchema,
  taskStatusSchema,
  type WorkspaceSettings,
  type WorkspaceSettingsFields,
  type WorkspaceSettingsView,
  type FolderHealthSummary,
  type Forecast,
  type LocalMergePreview,
  type LocalMergeResult,
  type QuotaState,
  type RollbackResult,
  type SteerNote,
  type Task,
  type TaskEngine,
  type WsEvent,
} from '@aiteam/shared';
import type {
  AssistantAction,
  AssistantReply,
  DeleteInfo,
  PresetSummary,
  TaskListResult,
} from '../api/client';
import type { DemoEngine } from './engine';
import { type Ctx, cancelTask, windowOf } from './lifecycle';
import { demoGetPhoneNotify, demoPutPhoneNotify, demoTestPhoneNotify } from './phone';
import { demoGetUsageYield, demoPutUsageYield } from './usageYield';
import { demoWarnings, planFor } from './plan';
import {
  createDemoSchedule,
  deleteDemoSchedule,
  listDemoSchedules,
  patchDemoSchedule,
  runDemoScheduleNow,
} from './schedules';
import {
  type DemoState,
  blockedTaskIds,
  runBriefOf,
  sortedTasks,
  taskById,
  taskForRun,
} from './state';
import { HOUR, MIN, fakeSha, folderName, iso, titleFromPrompt } from './util';

/**
 * The demo's stand-in for the server's HTTP API. It answers every endpoint
 * the dashboard calls from the in-memory state. A button press changes that
 * state and sends the events the real server would have sent. Nothing here
 * touches the network.
 */
export interface ApiRequest {
  method: string;
  /** Path after "/api", e.g. "/tasks/t-1/accept". */
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export interface ApiReply {
  status: number;
  body: unknown;
}

interface Call {
  engine: DemoEngine;
  state: DemoState;
  ctx: Ctx;
  params: string[];
  query: URLSearchParams;
  body: Record<string, unknown>;
}

type Handler = (call: Call) => ApiReply;

const ok = (body: unknown, status = 200): ApiReply => ({ status, body });
const fail = (status: number, error: string): ApiReply => ({ status, body: { error } });
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const PRESETS: PresetSummary[] = [
  {
    name: 'feature-dev',
    stages: [
      { stage: 'pm', consumes: [], produces: 'plan' },
      { stage: 'backend', consumes: ['plan'], produces: 'diff' },
      { stage: 'qa', consumes: ['plan', 'diff'], produces: 'test-result' },
      { stage: 'techlead', consumes: ['diff', 'test-result'], produces: 'review' },
    ],
  },
  {
    name: 'frontend-dev',
    stages: [
      { stage: 'pm', consumes: [], produces: 'plan' },
      { stage: 'designer', consumes: ['plan'], produces: 'design' },
      { stage: 'frontend', consumes: ['plan', 'design'], produces: 'diff' },
      { stage: 'techlead', consumes: ['diff'], produces: 'review' },
    ],
  },
  {
    name: 'build-fix',
    stages: [
      { stage: 'pm', consumes: [], produces: 'plan' },
      { stage: 'devops', consumes: ['plan'], produces: 'diff' },
      { stage: 'techlead', consumes: ['diff'], produces: 'review' },
    ],
  },
];

// --- helpers -----------------------------------------------------------------

interface NewTaskInput {
  prompt: string;
  title?: string;
  preset?: string;
  workspacePath: string;
  priority?: number;
  engine?: unknown;
  planFirst?: boolean;
  isolated?: boolean;
  solo?: boolean;
  parentTaskId?: string;
}

function addTask(call: Call, input: NewTaskInput): Task {
  const { state, ctx } = call;
  const at = iso(ctx.now());
  state.counters.task += 1;
  const engine: TaskEngine = TASK_ENGINES.includes(input.engine as TaskEngine) ? (input.engine as TaskEngine) : 'codex';
  const task: Task = {
    id: `t-demo-${state.counters.task}`,
    title: input.title?.trim() || titleFromPrompt(input.prompt),
    prompt: input.prompt,
    preset: input.preset?.trim() || 'auto',
    workspacePath: input.workspacePath,
    priority: input.priority ?? 0,
    position: Math.max(0, ...state.tasks.map((t) => t.position)) + 1,
    status: 'pending',
    runId: null,
    parentTaskId: input.parentTaskId ?? null,
    engine,
    planFirst: input.planFirst ?? false,
    isolated: input.isolated ?? false,
    solo: input.solo ?? false,
    holdReason: null,
    createdAt: at,
    updatedAt: at,
  };
  state.tasks.push(task);
  if (!state.recentWorkspaces.includes(task.workspacePath)) state.recentWorkspaces.unshift(task.workspacePath);
  return task;
}

const queuedEvent = (task: Task): WsEvent => ({
  type: 'task-queued',
  taskId: task.id,
  title: task.title,
  status: task.status,
  createdAt: task.createdAt,
});

const updatedEvent = (task: Task): WsEvent => ({
  type: 'task-updated',
  taskId: task.id,
  status: task.status,
  updatedAt: task.updatedAt,
});

const notFoundTask = (id: string): ApiReply => fail(404, `「${id}」라는 일을 찾지 못했어요. 목록을 새로고침해 보세요.`);

function dropTask(state: DemoState, task: Task): void {
  state.tasks = state.tasks.filter((t) => t.id !== task.id);
  if (task.runId && !state.tasks.some((t) => t.runId === task.runId)) {
    delete state.runs[task.runId];
    delete state.stages[task.runId];
    delete state.artifacts[task.runId];
    delete state.activity[task.runId];
    delete state.steer[task.runId];
  }
}

function titleOf(task: Task): string {
  const raw = task.title?.trim() || task.prompt.split('\n')[0];
  return raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
}

// --- reading -----------------------------------------------------------------

const listTasks: Handler = ({ state }) => {
  const runs: TaskListResult['runs'] = {};
  for (const t of state.tasks) {
    const run = t.runId ? state.runs[t.runId] : undefined;
    if (t.runId && run) runs[t.runId] = runBriefOf(run);
  }
  const body: TaskListResult = { tasks: sortedTasks(state), blockedTaskIds: blockedTaskIds(state), runs };
  return ok(body);
};

const quota: Handler = ({ state, ctx }) => {
  const now = ctx.now();
  const win = windowOf(state, now);
  const running = state.tasks.find((t) => t.status === 'running');
  const body: QuotaState = {
    windowTokensUsed: state.quota.claudeTokens,
    windowStartedAt: win.startedAt,
    windowResetAt: win.resetAt,
    sleeping: false,
    sleepUntil: null,
    lastRateLimitAt: iso(now - 26 * HOUR),
    activeTaskId: running?.id ?? null,
    activeRunId: running?.runId ?? null,
    consecutiveFailures: 0,
    updatedAt: iso(now),
    authHalt: null,
    disk: { freeMb: 182_400, low: false },
    codex: { sleeping: false, sleepUntil: null, windowTokensUsed: state.quota.codexTokens },
    // M59: what Claude would say about the window — shown as "이번 5시간 창 N% 사용".
    usageReading: { utilizationPct: 38, windowType: 'five_hour', resetsAt: win.resetAt, seenAt: iso(now - 4 * 60_000) },
    usageGate: null,
  };
  return ok(body);
};

const forecast: Handler = ({ state, ctx }) => {
  const now = ctx.now();
  const remaining = state.tasks.filter((t) => t.status === 'pending' || t.status === 'paused' || t.status === 'running');
  const finished = state.tasks.filter((t) => t.status === 'completed').length;
  const typical = finished > 0 ? state.typicalRunMinutes : null;
  if (remaining.length === 0 || typical === null) {
    const body: Forecast = {
      remainingTasks: remaining.length,
      typicalRunMinutes: typical,
      sampleSize: finished,
      etaAt: null,
      basis: remaining.length === 0 ? '남은 일이 없어요.' : '아직 끝낸 일이 없어서 시간을 짐작할 수 없어요.',
    };
    return ok(body);
  }
  let minutes = 0;
  for (const t of remaining) {
    const run = t.runId ? state.runs[t.runId] : undefined;
    if (t.status === 'running' && run) {
      const spent = (now - Date.parse(run.createdAt)) / MIN;
      minutes += Math.max(2, typical - spent);
    } else {
      minutes += typical;
    }
  }
  const body: Forecast = {
    remainingTasks: remaining.length,
    typicalRunMinutes: typical,
    sampleSize: finished,
    etaAt: iso(now + minutes * MIN),
    basis: `최근에 끝낸 ${finished}건은 보통 ${typical}분씩 걸렸어요. 남은 ${remaining.length}건을 차례로 하면 이 시각쯤 끝나요.`,
  };
  return ok(body);
};

const workspaces: Handler = ({ state }) => {
  const option = (path: string) => ({ path, name: folderName(path), display: path });
  return ok({
    recent: state.recentWorkspaces.map(option),
    discovered: state.discoveredWorkspaces.filter((p) => !state.recentWorkspaces.includes(p)).map(option),
  });
};

const deleteInfo: Handler = ({ state, params }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  const sharing = state.tasks.filter((t) => t.workspacePath === task.workspacePath);
  const body: DeleteInfo = {
    workspacePath: task.workspacePath,
    folderName: folderName(task.workspacePath),
    blockedReason: sharing.some((t) => t.status === 'running') ? '지금 일하는 중이라 지울 수 없어요. 끝난 뒤에 다시 해 주세요.' : null,
    affectedTasks: sharing.map((t) => ({ id: t.id, title: t.title, status: t.status })),
    githubUrl: null,
  };
  return ok(body);
};

/**
 * 내 폴더에 반영 (M59-E). The demo has no real folder or git, so it says so
 * instead of pretending to merge — the dialog still opens and reads right.
 */
const DEMO_NO_FOLDER = '체험판에는 진짜 폴더가 없어서 내 폴더에 반영해 볼 수는 없어요.';

const localMergePreview: Handler = ({ state, params }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  const body: LocalMergePreview = {
    taskId: task.id,
    folder: task.workspacePath,
    targetBranch: 'main',
    sourceBranch: task.workBranch ?? `aiteam/${task.id}`,
    files: [],
    fileCount: 0,
    commitCount: 0,
    includes: [],
    alreadyMerged: false,
    blockedReason: DEMO_NO_FOLDER,
    dirtyFiles: [],
  };
  return ok(body);
};

const localMerge: Handler = ({ state, params }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  const body: LocalMergeResult = { ok: false, reason: 'not-ready', message: DEMO_NO_FOLDER };
  return { status: 409, body: { ...body, error: DEMO_NO_FOLDER } };
};

// --- one run -----------------------------------------------------------------

const getRun: Handler = ({ state, params }) => {
  const run = state.runs[params[0]];
  return run ? ok(run) : fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
};

const getArtifacts: Handler = ({ state, params }) => {
  if (!state.runs[params[0]]) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  return ok({ artifacts: state.artifacts[params[0]] ?? [] });
};

const getActivity: Handler = ({ state, params, query }) => {
  if (!state.runs[params[0]]) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  const limit = Math.max(1, Math.min(1000, Number(query.get('limit')) || 200));
  return ok({ entries: (state.activity[params[0]] ?? []).slice(-limit) });
};

const getStages: Handler = ({ state, params }) => {
  if (!state.runs[params[0]]) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  return ok({ stages: state.stages[params[0]] ?? [] });
};

const getSteer: Handler = ({ state, params }) => {
  if (!state.runs[params[0]]) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  return ok({ notes: state.steer[params[0]] ?? [] });
};

const postSteer: Handler = ({ state, params, body, ctx }) => {
  const run = state.runs[params[0]];
  if (!run) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  const note = text(body.text);
  if (!note) return fail(400, '남길 말을 적어주세요.');
  if (run.status !== 'running') return fail(409, '지금 일하는 중인 일에만 말을 남길 수 있어요.');
  state.counters.steer += 1;
  const created: SteerNote = {
    id: state.counters.steer,
    runId: run.id,
    text: note,
    createdAt: iso(ctx.now()),
    consumedAt: null,
    consumedStage: null,
  };
  (state.steer[run.id] ??= []).push(created);
  return ok(created, 201);
};

// M59 질문 카드: the demo team never asks, so there is never a card to answer.
const getRunQuestions: Handler = ({ state, params }) => {
  if (!state.runs[params[0]]) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  return ok({ questions: [] });
};

const rollback: Handler = ({ state, params, body, ctx }) => {
  const runId = params[0];
  const run = state.runs[runId];
  if (!run) return fail(404, `기록「${runId}」을 찾지 못했어요.`);
  const records = state.stages[runId] ?? [];
  const index = records.findIndex((r) => r.stage === text(body.toStage));
  if (index === -1) return fail(400, '어느 단계로 돌아갈지 골라주세요.');
  if (run.status === 'running') return fail(409, '일하는 중에는 되돌릴 수 없어요. 먼저 멈춰주세요.');
  if (!records[index].canRollbackTo) return fail(409, '이 단계로는 되돌릴 수 없어요. 그 뒤에 바뀐 파일이 없어요.');

  const reverted = records
    .slice(index + 1)
    .filter((r) => r.commitSha)
    .map((r) => r.commitSha as string)
    .reverse();
  const head = fakeSha(`${runId}:revert:${records[index].stage}:${ctx.now()}`);
  records.forEach((r, i) => {
    r.canRollbackTo = i < index && records.slice(i + 1, index + 1).some((x) => x.commitSha);
  });
  run.updatedAt = iso(ctx.now());
  const result: RollbackResult = { reverted, head };
  return ok(result);
};

const mergePr: Handler = ({ engine, state, params, ctx }) => {
  const run = state.runs[params[0]];
  if (!run) return fail(404, `기록「${params[0]}」을 찾지 못했어요.`);
  if (run.prNumber == null) return fail(409, '올릴 PR이 없어요.');
  if (run.prMergedAt) return fail(409, '이미 반영했어요.');
  run.prMergedAt = iso(ctx.now());
  run.updatedAt = run.prMergedAt;
  const task = taskForRun(state, run.id);
  if (task) {
    task.updatedAt = run.prMergedAt;
    engine.emit([updatedEvent(task)]);
  }
  return ok({ merged: true });
};

// --- tasks -------------------------------------------------------------------

/**
 * Pictures (M59 사진 첨부) sent with a demo task or follow-up are not kept:
 * nothing leaves the page, and there is no server to hand them back — the task
 * is made as if none were attached, so no thumbnail can point at nothing.
 */
const createTask: Handler = (call) => {
  const prompt = text(call.body.prompt);
  const workspacePath = text(call.body.workspacePath);
  if (!prompt) return fail(400, '맡길 일을 적어주세요.');
  if (!workspacePath) return fail(400, '어느 폴더에서 일할지 골라주세요.');
  const task = addTask(call, {
    prompt,
    title: text(call.body.title),
    preset: text(call.body.preset),
    workspacePath,
    priority: typeof call.body.priority === 'number' ? call.body.priority : 0,
    engine: call.body.engine,
    planFirst: call.body.planFirst === true,
    isolated: call.body.isolated === true,
    solo: call.body.solo === true,
  });
  call.engine.emit([queuedEvent(task)]);
  return ok(task, 201);
};

const createBatch: Handler = (call) => {
  const workspacePath = text(call.body.workspacePath);
  const prompts = Array.isArray(call.body.prompts) ? call.body.prompts.map(text).filter(Boolean) : [];
  if (prompts.length === 0) return fail(400, '맡길 일을 한 줄에 하나씩 적어주세요.');
  if (!workspacePath) return fail(400, '어느 폴더에서 일할지 골라주세요.');
  const tasks = prompts.map((prompt) =>
    addTask(call, { prompt, workspacePath, preset: text(call.body.preset), engine: call.body.engine, solo: call.body.solo === true }),
  );
  call.engine.emit(tasks.map(queuedEvent));
  return ok({ tasks }, 201);
};

/** The demo's stand-in for POST /api/tasks/precheck: a rough team guess, and the one warning visitors are likely to try. */
const precheck: Handler = ({ state, body }) => {
  const prompt = text(body.prompt);
  if (!prompt) return fail(400, '무엇을 할지 먼저 적어주세요.');
  const warnings = demoWarnings(prompt);
  const preset = text(body.preset) || 'auto';
  if (preset !== 'auto') {
    const named = PRESETS.find((p) => p.name === preset);
    return ok({ kind: null, size: null, reason: '직접 고른 팀 구성 그대로 해요.', stages: named?.stages.map((s) => s.stage) ?? [], warnings });
  }
  // A request the demo already knows keeps the team it really has.
  const known = Object.values(state.runs).find((r) => r.task === prompt);
  const plan = planFor(prompt, { solo: body.solo === true, planFirst: body.planFirst === true });
  const stages = known && state.stages[known.id] ? state.stages[known.id].map((s) => s.stage) : plan.stages;
  return ok({ kind: plan.kind, size: plan.size, reason: plan.reason, stages, warnings });
};

const patchTask: Handler = ({ engine, state, params, body, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  const onlyPending = ['prompt', 'planFirst', 'isolated', 'solo'].some((k) => k in body);
  if (onlyPending && task.status !== 'pending') {
    return fail(409, '아직 시작하기 전인 일만 내용을 바꿀 수 있어요.');
  }
  if ('status' in body) {
    const parsed = taskStatusSchema.safeParse(body.status);
    if (!parsed.success) return fail(400, '바꿀 수 없는 상태예요.');
    if (task.status === 'running') return fail(409, '일하는 중인 일은 "취소"로 멈춰주세요.');
    task.status = parsed.data;
  }
  if (typeof body.title === 'string') task.title = body.title.trim() || task.title;
  if (typeof body.prompt === 'string' && text(body.prompt)) task.prompt = text(body.prompt);
  if (typeof body.priority === 'number') task.priority = body.priority;
  if (typeof body.position === 'number') task.position = body.position;
  if (typeof body.planFirst === 'boolean') task.planFirst = body.planFirst;
  if (typeof body.isolated === 'boolean') task.isolated = body.isolated;
  if (typeof body.solo === 'boolean') task.solo = body.solo;
  task.updatedAt = iso(ctx.now());
  engine.emit([updatedEvent(task)]);
  return ok(task);
};

const removeTask: Handler = ({ engine, state, params, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (task.status === 'running') return fail(409, '일하는 중이라 지울 수 없어요. 먼저 취소해 주세요.');
  dropTask(state, task);
  engine.emit([{ type: 'task-updated', taskId: task.id, status: 'cancelled', updatedAt: iso(ctx.now()) }]);
  return ok({ removed: true });
};

const followUp: Handler = (call) => {
  const parent = taskById(call.state, call.params[0]);
  if (!parent) return notFoundTask(call.params[0]);
  const prompt = text(call.body.prompt);
  if (!prompt) return fail(400, '이어서 하고 싶은 일을 적어주세요.');
  const task = addTask(call, {
    prompt,
    workspacePath: parent.workspacePath,
    engine: parent.engine,
    parentTaskId: parent.id,
  });
  call.engine.emit([queuedEvent(task)]);
  return ok(task, 201);
};

/** M56-②: like followUp, with the owner's line comments as the request. Nothing leaves the page. */
const reviewComments: Handler = (call) => {
  const parent = taskById(call.state, call.params[0]);
  if (!parent) return notFoundTask(call.params[0]);
  if (parent.status !== 'completed' && parent.status !== 'needs-review') {
    return fail(409, '끝났거나 봐달라고 한 작업에서만 코멘트로 다시 시킬 수 있어요.');
  }
  const parsed = reviewCommentsRequestSchema.safeParse(call.body);
  if (!parsed.success) return fail(400, '보낸 코멘트 형식이 올바르지 않아요.');
  const { comments, note } = parsed.data;
  const task = addTask(call, {
    title: `${parent.title || '이전 작업'} — 리뷰 코멘트 ${comments.length}개 반영`,
    prompt: formatReviewComments(comments, note),
    workspacePath: parent.workspacePath,
    engine: parent.engine,
    parentTaskId: parent.id,
  });
  const events: WsEvent[] = [queuedEvent(task)];
  const acceptedParent = parent.status === 'needs-review';
  if (acceptedParent) {
    parent.status = 'completed';
    parent.updatedAt = iso(call.ctx.now());
    events.push(updatedEvent(parent));
  }
  call.engine.emit(events);
  return ok({ task, acceptedParent, prUrl: null, publishError: null }, 201);
};

const cancel: Handler = ({ engine, state, params, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (!['pending', 'paused', 'running'].includes(task.status)) {
    return fail(409, '이미 끝났거나 멈춘 일이에요.');
  }
  const wasRunning = task.status === 'running';
  engine.emit(cancelTask(ctx, task));
  return ok(wasRunning ? { cancelled: true, requested: true } : { cancelled: true });
};

const retry: Handler = ({ engine, state, params, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (task.status !== 'failed' && task.status !== 'cancelled') return fail(409, '멈추거나 실패한 일만 다시 할 수 있어요.');
  task.status = 'pending';
  task.updatedAt = iso(ctx.now());
  engine.emit([updatedEvent(task)]);
  return ok({ retrying: true, resumedRunId: task.runId });
};

const accept: Handler = ({ engine, state, params, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (task.status !== 'needs-review') return fail(409, '봐달라고 한 일이 아니에요.');
  const run = task.runId ? state.runs[task.runId] : undefined;
  const at = iso(ctx.now());
  let prUrl: string | null = null;
  if (run) {
    const folder = folderName(task.workspacePath);
    const used = Object.values(state.runs)
      .filter((r) => r.prUrl?.includes(`/demo/${folder}/pull/`))
      .map((r) => r.prNumber ?? 0);
    const number = Math.max(0, ...used) + 1;
    run.prNumber = number;
    run.prUrl = prUrl = `https://example.com/demo/${folder}/pull/${number}`;
    run.prBranch = `aiteam/${task.id.replace(/^t-/, '')}`;
    run.prMergedAt = null;
    run.lastPauseReason = null;
    run.updatedAt = at;
  }
  task.status = 'completed';
  task.updatedAt = at;
  engine.emit([updatedEvent(task)]);
  return ok({ accepted: true, prUrl, publishError: null });
};

const approvePlan: Handler = ({ engine, state, params, body, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (task.status !== 'paused' || !task.holdReason) return fail(409, '승인을 기다리는 일이 아니에요.');
  const at = iso(ctx.now());
  const note = text(body.note);
  if (note && task.runId) {
    state.counters.steer += 1;
    (state.steer[task.runId] ??= []).push({
      id: state.counters.steer,
      runId: task.runId,
      text: note,
      createdAt: at,
      consumedAt: null,
      consumedStage: null,
    });
  }
  const run = task.runId ? state.runs[task.runId] : undefined;
  if (run) {
    run.status = 'queued';
    run.lastPauseReason = null;
    run.updatedAt = at;
  }
  task.status = 'pending';
  task.holdReason = null;
  task.updatedAt = at;
  engine.emit([updatedEvent(task)]);
  return ok({ approved: true });
};

const revisePlan: Handler = ({ engine, state, params, body, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  if (task.status !== 'paused' || !task.holdReason || !task.runId) return fail(409, '계획을 기다리는 일이 아니에요.');
  const feedback = text(body.feedback);
  if (!feedback) return fail(400, '어떻게 고치면 좋을지 적어주세요.');

  const at = iso(ctx.now());
  const list = (state.artifacts[task.runId] ??= []);
  const previous = [...list].reverse().find((a) => a.type === 'plan');
  const previousText = (previous?.payload as { summary?: string } | undefined)?.summary ?? '';
  state.counters.artifact += 1;
  const revised = {
    id: `a-${task.runId}-plan-${state.counters.artifact}`,
    runId: task.runId,
    type: 'plan' as const,
    producedBy: 'pm',
    parentIds: previous ? [previous.id] : [],
    createdAt: at,
    payload: { summary: `${previousText}\n\n## 고친 점\n- 말씀하신 내용을 계획에 넣었어요: ${feedback}` },
  };
  list.push(revised);
  task.updatedAt = at;
  engine.emit(
    [
      {
        type: 'artifact-created',
        runId: task.runId,
        artifactId: revised.id,
        artifactType: 'plan',
        producedBy: 'pm',
        createdAt: at,
      },
      updatedEvent(task),
    ],
    // A rewritten plan takes a moment, so it arrives well after the button press.
    30,
  );
  return ok({ revising: true });
};

const deleteWorkspace: Handler = ({ engine, state, params, body, ctx }) => {
  const task = taskById(state, params[0]);
  if (!task) return notFoundTask(params[0]);
  const name = folderName(task.workspacePath);
  if (text(body.confirm) !== name) return fail(400, `폴더 이름 "${name}"을 똑같이 적어야 지울 수 있어요.`);
  const sharing = state.tasks.filter((t) => t.workspacePath === task.workspacePath);
  if (sharing.some((t) => t.status === 'running')) return fail(409, '지금 일하는 중이라 지울 수 없어요.');
  const at = iso(ctx.now());
  for (const t of sharing) dropTask(state, t);
  state.recentWorkspaces = state.recentWorkspaces.filter((p) => p !== task.workspacePath);
  engine.emit(sharing.map((t) => ({ type: 'task-updated' as const, taskId: t.id, status: 'cancelled' as const, updatedAt: at })));
  return ok({ deleted: true });
};

// --- backlog, assistant, learning ------------------------------------------------

const listBacklog: Handler = ({ state }) => ok({ backlog: state.backlog });

/** Same three numbers the real server counts: open suggestions, lessons, study notes. */
const moreCounts: Handler = ({ state }) =>
  ok({
    backlog: state.backlog.filter((b) => b.status === 'open').length,
    lessons: state.lessons.length,
    study: state.trends.reduce((n, r) => n + r.notes.length, 0),
  });

const queueBacklog: Handler = (call) => {
  const item = call.state.backlog.find((b) => b.id === call.params[0]);
  if (!item) return fail(404, '그 제안을 찾지 못했어요.');
  if (item.status !== 'open') return fail(409, '이미 처리한 제안이에요.');
  const task = addTask(call, { prompt: `${item.title}\n${item.detail}`, title: item.title, workspacePath: item.workspacePath });
  item.status = 'queued';
  item.taskId = task.id;
  item.updatedAt = task.createdAt;
  call.engine.emit([queuedEvent(task)]);
  return ok({ queued: true, task }, 201);
};

const dismissBacklog: Handler = ({ state, params, ctx }) => {
  const item = state.backlog.find((b) => b.id === params[0]);
  if (!item) return fail(404, '그 제안을 찾지 못했어요.');
  item.status = 'dismissed';
  item.updatedAt = iso(ctx.now());
  return ok({ dismissed: true });
};

const dismissAllBacklog: Handler = ({ state, body, ctx }) => {
  const source = text(body.source);
  let count = 0;
  for (const item of state.backlog) {
    if (item.status !== 'open' || (source && item.source !== source)) continue;
    item.status = 'dismissed';
    item.updatedAt = iso(ctx.now());
    count += 1;
  }
  return ok({ dismissed: count });
};

function answer(state: DemoState, message: string): AssistantReply {
  const failed = state.tasks.find((t) => t.status === 'failed');
  const review = state.tasks.filter((t) => t.status === 'needs-review');
  const running = state.tasks.filter((t) => t.status === 'running');
  const toMerge = state.tasks.filter((t) => {
    const run = t.runId ? state.runs[t.runId] : undefined;
    return t.status === 'completed' && run?.prNumber != null && run.prMergedAt == null;
  });

  if (/실패|멈춘|왜|안 ?돼/.test(message) && failed) {
    const reason = reasonForDisplay(failed.runId ? state.runs[failed.runId]?.lastPauseReason : null);
    const action: AssistantAction = {
      kind: 'retry',
      taskId: failed.id,
      label: '다시 해보기',
      detail: `멈춘 「${titleOf(failed)}」을 끝난 단계는 건너뛰고 이어서 다시 해요`,
    };
    return { text: `「${titleOf(failed)}」가 멈췄어요. ${reason || '기록을 보면 이유가 적혀 있어요.'}`, actions: [action], offline: true };
  }
  if (/반영|합치|머지|올려/.test(message) && toMerge.length > 0) {
    const first = toMerge[0];
    const run = state.runs[first.runId ?? ''];
    return {
      text: `「${titleOf(first)}」는 다 만들어서 올릴 준비가 끝났어요. 합치면 실제 프로젝트에 들어가요.`,
      actions: run
        ? [{ kind: 'merge', runId: run.id, taskId: first.id, label: '반영하기', detail: `PR #${run.prNumber}을 프로젝트에 합쳐요` }]
        : [],
      offline: true,
    };
  }
  if (/검토|리뷰|봐줘|확인/.test(message) && review.length > 0) {
    return {
      text: `${review.length}건이 팀장의 확인을 기다리고 있어요. 「${titleOf(review[0])}」는 입력 검사가 더 필요하다고 해서 멈춰 있어요.`,
      actions: [],
      offline: true,
    };
  }
  if (/지금|상황|진행|뭐 ?해|뭐하/.test(message)) {
    const now = running.length > 0 ? `지금은 「${titleOf(running[0])}」를 하고 있어요.` : '지금은 쉬고 있어요.';
    const waiting = state.tasks.filter((t) => t.status === 'pending').length;
    return { text: `${now} 기다리는 일이 ${waiting}건 있어요.`, actions: [], offline: true };
  }
  return {
    text: '여기는 데모라서 미리 준비한 답만 해요. "지금 상황", "실패한 일", "검토할 일", "반영할 일"을 물어보세요.',
    actions: [],
    offline: true,
  };
}

const ask: Handler = ({ state, body }) => {
  const message = text(body.message);
  if (!message) return fail(400, '물어볼 말을 적어주세요.');
  return ok(answer(state, message));
};

// --- M56 ⑨ 폴더 설정 · ⑥ 화면 캡처 ------------------------------------------------

/** What the demo's folders "have saved". Kept per folder for the page's lifetime. */
const demoFolderSettings = new Map<string, WorkspaceSettings>();

function demoSettingsFor(path: string): WorkspaceSettings {
  return (
    demoFolderSettings.get(path) ?? {
      workspacePath: path,
      setupCommand: 'pnpm install',
      testCommand: 'pnpm test',
      rules: '주석과 화면 문구는 한국어로 써요.\n결제 관련 코드는 건드리기 전에 계획부터 보여 주세요.',
      previewCommand: 'pnpm dev --port 5600',
      previewUrl: 'http://localhost:5600',
      updatedAt: null,
    }
  );
}

/** The demo folders all passed their last idle-time check a few hours ago (M59 건강검진). */
function demoHealth(path: string, now: number): FolderHealthSummary {
  return {
    status: 'passed',
    checkedAt: iso(now - 5 * HOUR),
    headSha: fakeSha(`${path}:health`),
    note: '',
    checks: [{ kind: 'test', command: 'pnpm test', status: 'passed', exitCode: 0, durationMs: 14_000, outputTail: '' }],
  };
}

const getFolderSettings: Handler = ({ query, ctx }) => {
  const path = text(query.get('path'));
  if (!path) return fail(400, '어느 폴더인지 알려 주세요 (path)');
  const view: WorkspaceSettingsView = {
    settings: demoSettingsFor(path),
    guides: { claudeMd: true, agentsMd: false },
    testCommandAgentBlocked: false,
    health: demoHealth(path, ctx.now()),
  };
  return ok(view);
};

const putFolderSettings: Handler = ({ body, ctx }) => {
  const path = text(body.path);
  if (!path) return fail(400, '어느 폴더인지 알려 주세요 (path)');
  const current = demoSettingsFor(path);
  const pick = (key: keyof WorkspaceSettingsFields) => (typeof body[key] === 'string' ? (body[key] as string).trim() : current[key]);
  const next: WorkspaceSettingsFields = {
    setupCommand: pick('setupCommand'),
    testCommand: pick('testCommand'),
    rules: pick('rules'),
    previewCommand: pick('previewCommand'),
    previewUrl: pick('previewUrl'),
  };
  const errors = checkWorkspaceSettings(next);
  const first = Object.values(errors)[0];
  if (first) return { status: 400, body: { error: first, fields: errors } };
  const saved: WorkspaceSettings = { workspacePath: path, ...next, updatedAt: iso(ctx.now()) };
  demoFolderSettings.set(path, saved);
  return ok({
    settings: saved,
    guides: { claudeMd: true, agentsMd: false },
    // The demo has no Bash guard to ask; a chained command is the common case it would refuse.
    testCommandAgentBlocked: /[;&|<>`$\\]/.test(saved.testCommand),
    health: demoHealth(path, ctx.now()),
  } satisfies WorkspaceSettingsView);
};

// --- the route table -----------------------------------------------------------------

const ID = '([^/]+)';
const routes: Array<[string, RegExp, Handler]> = [
  ['GET', /^\/presets$/, () => ok({ presets: PRESETS })],
  ['POST', /^\/runs$/, (call) => {
    const task = text(call.body.task);
    if (!task) return fail(400, '무엇을 할지 적어주세요.');
    const created = addTask(call, { prompt: task, workspacePath: call.state.recentWorkspaces[0] ?? '/demo/todo-app' });
    call.engine.emit([queuedEvent(created)]);
    return ok({ runId: `run-${created.id.replace(/^t-/, '')}` }, 201);
  }],
  ['GET', new RegExp(`^/runs/${ID}$`), getRun],
  ['GET', new RegExp(`^/runs/${ID}/artifacts$`), getArtifacts],
  ['GET', new RegExp(`^/runs/${ID}/activity$`), getActivity],
  ['GET', new RegExp(`^/runs/${ID}/stages$`), getStages],
  ['GET', new RegExp(`^/runs/${ID}/steer$`), getSteer],
  ['POST', new RegExp(`^/runs/${ID}/steer$`), postSteer],
  ['GET', new RegExp(`^/runs/${ID}/questions$`), getRunQuestions],
  ['GET', /^\/questions$/, () => ok({ questions: [] })],
  ['POST', new RegExp(`^/questions/${ID}/answer$`), () => fail(404, '그 질문을 찾지 못했어요')],
  ['POST', new RegExp(`^/runs/${ID}/rollback$`), rollback],
  ['POST', new RegExp(`^/runs/${ID}/merge$`), mergePr],
  ['GET', /^\/tasks$/, listTasks],
  ['POST', /^\/tasks$/, createTask],
  ['POST', /^\/tasks\/batch$/, createBatch],
  ['PATCH', new RegExp(`^/tasks/${ID}$`), patchTask],
  ['DELETE', new RegExp(`^/tasks/${ID}$`), removeTask],
  ['POST', new RegExp(`^/tasks/${ID}/follow-up$`), followUp],
  ['POST', new RegExp(`^/tasks/${ID}/review-comments$`), reviewComments],
  ['POST', new RegExp(`^/tasks/${ID}/cancel$`), cancel],
  ['POST', new RegExp(`^/tasks/${ID}/retry$`), retry],
  ['POST', new RegExp(`^/tasks/${ID}/accept$`), accept],
  ['POST', new RegExp(`^/tasks/${ID}/approve-plan$`), approvePlan],
  ['POST', new RegExp(`^/tasks/${ID}/revise-plan$`), revisePlan],
  ['GET', new RegExp(`^/tasks/${ID}/delete-info$`), deleteInfo],
  ['POST', new RegExp(`^/tasks/${ID}/delete-workspace$`), deleteWorkspace],
  ['GET', new RegExp(`^/tasks/${ID}/local-merge$`), localMergePreview],
  ['POST', new RegExp(`^/tasks/${ID}/local-merge$`), localMerge],
  ['POST', /^\/tasks\/precheck$/, precheck],
  ['GET', /^\/workspaces$/, workspaces],
  ['GET', /^\/quota$/, quota],
  ['GET', /^\/forecast$/, forecast],
  ['GET', /^\/engines$/, () => ok({ claude: { ready: true, reason: null }, codex: { ready: true, reason: null } })],
  ['POST', /^\/scheduler\/resume$/, () => ok({ resumed: true, tokenReloaded: false })],
  ['POST', /^\/ask$/, ask],
  ['GET', /^\/trends$/, ({ state }) => ok({ trends: state.trends })],
  ['GET', /^\/lessons$/, ({ state }) => ok({ lessons: state.lessons })],
  ['GET', /^\/backlog$/, listBacklog],
  ['GET', /^\/counts$/, moreCounts],
  ['POST', /^\/backlog\/dismiss-all$/, dismissAllBacklog],
  ['POST', new RegExp(`^/backlog/${ID}/queue$`), queueBacklog],
  ['POST', new RegExp(`^/backlog/${ID}/dismiss$`), dismissBacklog],
  ['GET', /^\/phone-notify$/, ({ state }) => demoGetPhoneNotify(state)],
  ['PUT', /^\/phone-notify$/, ({ state, body }) => demoPutPhoneNotify(state, body)],
  ['POST', /^\/phone-notify\/test$/, () => demoTestPhoneNotify()],
  // M59 내 몫 남기기 — see demo/usageYield.ts.
  ['GET', /^\/usage-yield$/, ({ state }) => demoGetUsageYield(state)],
  ['PUT', /^\/usage-yield$/, ({ state, body }) => demoPutUsageYield(state, body)],
  // M56-⑧ 예약 — see demo/schedules.ts.
  ['GET', /^\/schedules$/, ({ state, ctx }) => listDemoSchedules(state, ctx.now())],
  ['POST', /^\/schedules$/, ({ state, ctx, body }) => createDemoSchedule(state, ctx.now(), body)],
  ['PATCH', new RegExp(`^/schedules/${ID}$`), ({ state, ctx, params, body }) => patchDemoSchedule(state, ctx.now(), params[0], body)],
  ['DELETE', new RegExp(`^/schedules/${ID}$`), ({ state, ctx, params }) => deleteDemoSchedule(state, ctx.now(), params[0])],
  ['POST', new RegExp(`^/schedules/${ID}/run-now$`), (call) =>
    runDemoScheduleNow(call.state, call.ctx.now(), call.params[0], (s) => {
      const task = addTask(call, {
        prompt: s.prompt,
        title: s.title ?? undefined,
        preset: s.preset,
        workspacePath: s.workspacePath,
        engine: s.engine,
        planFirst: s.planFirst,
        isolated: s.isolated,
      });
      call.engine.emit([queuedEvent(task)]);
      return task;
    })],
  ['GET', /^\/workspace-settings$/, getFolderSettings],
  ['PUT', /^\/workspace-settings$/, putFolderSettings],
  // No screenshots in the demo: an empty list keeps the journey free of broken images.
  ['GET', new RegExp(`^/runs/${ID}/captures$`), () => ok({ captures: [] })],
  ['GET', new RegExp(`^/runs/${ID}/test-gate$`), () => ok({ records: [] })],
];

function parseBody(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export function handleApi(engine: DemoEngine, req: ApiRequest): ApiReply {
  const method = req.method.toUpperCase();
  const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
  for (const [routeMethod, pattern, handler] of routes) {
    if (routeMethod !== method) continue;
    const match = pattern.exec(path);
    if (!match) continue;
    const state = engine.state;
    return handler({
      engine,
      state,
      ctx: { state, now: engine.now },
      params: match.slice(1).map(decodeURIComponent),
      query: req.query,
      body: parseBody(req.body),
    });
  }
  return fail(404, `데모에는 없는 기능이에요 (${method} /api${path})`);
}
