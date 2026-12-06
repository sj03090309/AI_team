import type { ActivityKind, Artifact, Run, StageRecord, Task, WsEvent } from '@aiteam/shared';
import { planFor } from './plan';
import { ARTIFACT_FOR_STAGE, COMMITTING_STAGES, type DemoState, taskForRun } from './state';
import { HOUR, MIN, fakeSha, folderName, iso, syntheticPatch } from './util';

/**
 * The changes a run goes through — starting, a stage beginning and ending,
 * a file being touched, finishing. The scenario and the button handlers both
 * use these, so a button press and the scripted story move the same state and
 * send the same kinds of events.
 *
 * Every function changes `state` and returns the WebSocket events that
 * describe the change. None of them sends anything itself.
 */
export interface Ctx {
  state: DemoState;
  now(): number;
}

const TOKEN_BUDGET = 4_000_000;
const COST_BUDGET_USD = 20;

/** The usage window that is open right now: it rolls over every five hours. */
export function windowOf(state: DemoState, now: number): { startedAt: string; resetAt: string } {
  const span = 5 * HOUR;
  const elapsed = (130 * MIN + Math.max(0, now - state.bootAt)) % span;
  const start = now - elapsed;
  return { startedAt: iso(start), resetAt: iso(start + span) };
}

function quotaEvent(ctx: Ctx): WsEvent {
  return {
    type: 'quota-updated',
    windowTokensUsed: ctx.state.quota.claudeTokens,
    windowResetAt: windowOf(ctx.state, ctx.now()).resetAt,
    sleeping: false,
  };
}

/** Moves a task to `running`, making its run first if it has none yet. */
export function startTask(ctx: Ctx, task: Task): WsEvent[] {
  const { state } = ctx;
  const at = iso(ctx.now());
  let run: Run | undefined = task.runId ? state.runs[task.runId] : undefined;

  if (!run) {
    const plan = planFor(task.prompt, { solo: task.solo === true, planFirst: task.planFirst === true });
    const runId = `run-${task.id.replace(/^t-/, '')}`;
    run = {
      id: runId,
      preset: plan.preset,
      task: task.prompt,
      status: 'running',
      tokenBudget: TOKEN_BUDGET,
      costBudgetUsd: COST_BUDGET_USD,
      tokensUsed: 0,
      costUsedUsd: 0,
      currentStage: null,
      prNumber: null,
      prUrl: null,
      prBranch: null,
      prMergedAt: null,
      lastPauseReason: null,
      createdAt: at,
      updatedAt: at,
    };
    state.runs[runId] = run;
    state.stages[runId] = plan.stages.map((stage) => ({
      stage,
      role: stage,
      status: 'pending',
      startedAt: null,
      endedAt: null,
      commitSha: null,
      canRollbackTo: false,
    }));
    state.artifacts[runId] = [];
    state.activity[runId] = [];
    state.steer[runId] = [];
    task.runId = runId;
  }

  const records = state.stages[run.id] ?? [];
  // A stage that failed last time gets another go; finished ones are kept.
  for (const r of records) {
    if (r.status === 'failed') Object.assign(r, { status: 'pending', startedAt: null, endedAt: null });
    r.canRollbackTo = false;
  }
  run.status = 'running';
  run.lastPauseReason = null;
  run.updatedAt = at;
  task.status = 'running';
  task.holdReason = null;
  task.updatedAt = at;

  return [
    { type: 'task-started', taskId: task.id, runId: run.id, startedAt: at },
    {
      type: 'run-started',
      runId: run.id,
      preset: run.preset,
      task: run.task,
      tokenBudget: run.tokenBudget,
      costBudgetUsd: run.costBudgetUsd,
      createdAt: run.createdAt,
      stages: records.map((r) => r.stage),
    },
  ];
}

export function runningStage(state: DemoState, runId: string): StageRecord | undefined {
  return state.stages[runId]?.find((r) => r.status === 'running');
}

export function nextPendingStage(state: DemoState, runId: string): StageRecord | undefined {
  return state.stages[runId]?.find((r) => r.status === 'pending');
}

/** A teammate picks up the work. Waiting steer notes are handed over right here. */
export function beginStage(ctx: Ctx, runId: string, stage: string): WsEvent[] {
  const { state } = ctx;
  const run = state.runs[runId];
  const record = state.stages[runId]?.find((r) => r.stage === stage);
  if (!run || !record) return [];
  const at = iso(ctx.now());

  record.status = 'running';
  record.startedAt = at;
  record.endedAt = null;
  run.currentStage = stage;
  run.updatedAt = at;

  const events: WsEvent[] = [{ type: 'stage-started', runId, stage, agent: stage, status: 'running', startedAt: at }];
  for (const note of state.steer[runId] ?? []) {
    if (note.consumedAt !== null) continue;
    note.consumedAt = at;
    note.consumedStage = stage;
    events.push({ type: 'steer-consumed', runId, noteId: note.id, stage });
  }
  return events;
}

/** One file touched, one command run — the line in the live activity feed. */
export function addActivity(ctx: Ctx, runId: string, stage: string, kind: ActivityKind, target: string): WsEvent[] {
  const { state } = ctx;
  if (!state.runs[runId]) return [];
  state.counters.activity += 1;
  const entry = {
    id: state.counters.activity,
    runId,
    stage,
    role: stage,
    kind,
    target,
    at: iso(ctx.now()),
  };
  (state.activity[runId] ??= []).push(entry);
  return [{ type: 'activity', entry }];
}

export interface HandOff {
  summary: string;
  files?: { path: string; isNew?: boolean }[];
  patch?: string;
}

const STAGE_TEXT: Record<string, (task: Task | undefined) => string> = {
  pm: (t) => `## 무엇을 만들까요\n${t?.title ?? '요청한 일'}\n\n## 끝났다고 볼 기준\n- 예전 화면과 데이터가 그대로 동작해요.\n- 새로고침해도 결과가 남아 있어요.`,
  designer: () => '## 화면 모양\n- 기존 화면과 같은 색과 간격을 써요.\n- 글씨가 길어도 줄이 바뀌고 화면 밖으로 나가지 않아요.',
  backend: (t) => `${t?.title ?? '요청한 일'}에 필요한 기능을 만들었어요. 예전 데이터도 그대로 열려요.`,
  frontend: (t) => `${t?.title ?? '요청한 일'} 화면을 만들었어요. 좁은 화면에서도 확인했어요.`,
  devops: () => '설정을 고치고 빌드가 끝까지 되는 것을 확인했어요.',
  qa: () => '## 결과\n- 새로 만든 테스트가 모두 통과했어요.\n- 빌드도 오류 없이 끝났어요.',
  techlead: () => '## 판정: 승인\n핵심 근거: 요청한 대로 동작하고 테스트가 통과해요.',
};

/** The hand-off text for a stage when the script has nothing specific to say. */
export function defaultHandOff(stage: string, task: Task | undefined): HandOff {
  const summary = (STAGE_TEXT[stage] ?? STAGE_TEXT.pm)(task);
  if (stage === 'backend' || stage === 'frontend' || stage === 'devops') {
    return {
      summary,
      files: [{ path: 'src/App.tsx' }, { path: 'src/components/Tag.tsx', isNew: true }],
    };
  }
  return { summary };
}

/** A teammate finishes: the stage closes, the hand-off is filed, usage grows. */
export function finishStage(ctx: Ctx, runId: string, stage: string, handOff: HandOff, tokens: number): WsEvent[] {
  const { state } = ctx;
  const run = state.runs[runId];
  const records = state.stages[runId];
  const index = records?.findIndex((r) => r.stage === stage) ?? -1;
  if (!run || !records || index === -1) return [];
  const record = records[index];
  const at = iso(ctx.now());
  const task = taskForRun(state, runId);

  record.status = 'completed';
  record.endedAt = at;
  if (COMMITTING_STAGES.has(stage)) record.commitSha = fakeSha(`${runId}:${stage}`);
  run.updatedAt = at;
  run.tokensUsed += tokens;
  if (task?.engine === 'codex') state.quota.codexTokens += tokens;
  else state.quota.claudeTokens += tokens;

  const events: WsEvent[] = [{ type: 'stage-completed', runId, stage, agent: stage, status: 'completed', completedAt: at }];

  const type = ARTIFACT_FOR_STAGE[stage];
  if (type) {
    const list = (state.artifacts[runId] ??= []);
    const isCode = type === 'diff' || type === 'ui-diff' || type === 'rework';
    const before = records.slice(0, index).reverse().find((r) => r.commitSha);
    const files = handOff.files ?? [];
    const payload = isCode
      ? {
          summary: handOff.summary,
          baseSha: before?.commitSha ?? fakeSha(`${runId}:base`),
          commitSha: record.commitSha ?? fakeSha(`${runId}:base`),
          filesChanged: files.map((f) => f.path),
          patch: handOff.patch ?? syntheticPatch(files, runId),
        }
      : { summary: handOff.summary };
    state.counters.artifact += 1;
    const artifact: Artifact = {
      id: `a-${runId}-${stage}-${state.counters.artifact}`,
      runId,
      type,
      producedBy: stage,
      parentIds: list.length > 0 ? [list[list.length - 1].id] : [],
      createdAt: at,
      payload,
    };
    list.push(artifact);
    events.push({ type: 'artifact-created', runId, artifactId: artifact.id, artifactType: type, producedBy: stage, createdAt: at });
  }

  events.push({
    type: 'budget-updated',
    runId,
    tokensUsed: run.tokensUsed,
    tokenBudget: run.tokenBudget,
    costUsedUsd: run.costUsedUsd,
    costBudgetUsd: run.costBudgetUsd,
  });
  events.push(quotaEvent(ctx));
  return events;
}

function refreshRollback(state: DemoState, runId: string): void {
  const run = state.runs[runId];
  const records = state.stages[runId] ?? [];
  records.forEach((r, i) => {
    r.canRollbackTo = run?.status !== 'running' && r.status === 'completed' && records.slice(i + 1).some((x) => x.commitSha);
  });
}

/** The last stage is done. A finished run leaves a pull request open for the owner to land. */
export function finishRun(ctx: Ctx, runId: string): WsEvent[] {
  const { state } = ctx;
  const run = state.runs[runId];
  const task = taskForRun(state, runId);
  if (!run) return [];
  const at = iso(ctx.now());

  run.status = 'completed';
  run.currentStage = null;
  run.updatedAt = at;
  if (task) {
    const folder = folderName(task.workspacePath);
    const used = Object.values(state.runs)
      .filter((r) => r.prUrl?.includes(`/demo/${folder}/pull/`))
      .map((r) => r.prNumber ?? 0);
    const number = Math.max(0, ...used) + 1;
    run.prNumber = number;
    run.prUrl = `https://example.com/demo/${folder}/pull/${number}`;
    run.prBranch = `aiteam/${task.id.replace(/^t-/, '')}`;
    run.prMergedAt = null;
    task.status = 'completed';
    task.updatedAt = at;
  }
  refreshRollback(state, runId);

  const events: WsEvent[] = [{ type: 'run-completed', runId, status: 'completed', completedAt: at }];
  if (task) events.push({ type: 'task-completed', taskId: task.id, runId, status: 'completed', completedAt: at });
  return events;
}

/** Stops a task the owner no longer wants. A running one is interrupted first. */
export function cancelTask(ctx: Ctx, task: Task): WsEvent[] {
  const { state } = ctx;
  const at = iso(ctx.now());
  const wasRunning = task.status === 'running';
  const run = task.runId ? state.runs[task.runId] : undefined;

  task.status = 'cancelled';
  task.holdReason = null;
  task.updatedAt = at;

  if (!wasRunning || !run) return [{ type: 'task-updated', taskId: task.id, status: 'cancelled', updatedAt: at }];

  for (const r of state.stages[run.id] ?? []) {
    if (r.status === 'running') Object.assign(r, { status: 'skipped', endedAt: at });
  }
  run.status = 'cancelled';
  run.currentStage = null;
  run.lastPauseReason = '직접 멈췄어요';
  run.updatedAt = at;
  refreshRollback(state, run.id);

  return [
    { type: 'task-cancel-requested', taskId: task.id, requestedAt: at },
    { type: 'run-completed', runId: run.id, status: 'cancelled', completedAt: at },
    { type: 'task-completed', taskId: task.id, runId: run.id, status: 'cancelled', completedAt: at },
  ];
}
