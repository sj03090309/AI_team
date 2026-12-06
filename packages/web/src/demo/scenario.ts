import type { ActivityKind, WsEvent } from '@aiteam/shared';
import { IDS, LIVE_STAGES } from './fixture';
import { LIVE } from './content';
import {
  type Ctx,
  addActivity,
  beginStage,
  defaultHandOff,
  finishRun,
  finishStage,
  nextPendingStage,
  runningStage,
  startTask,
  windowOf,
  type HandOff,
} from './lifecycle';
import { type DemoState, nextPendingTask, taskById } from './state';
import { iso } from './util';

/**
 * The story the demo plays, about three minutes long, then starts over:
 * a feature goes through the whole team (기획자 → 디자이너 → 서버 담당 →
 * 테스트 담당 → 팀장), a note the owner left earlier reaches the next
 * teammate, the work is finished, and the next waiting task is picked up.
 *
 * Each step changes the demo state and returns the events that tell the
 * dashboard about it. A step never trusts that the story is still on track —
 * the owner may have cancelled the task or deleted it in the meantime — so
 * each one checks first and quietly does nothing if it no longer applies.
 */
export const LOOP_MS = 180_000;

export interface ScenarioStep {
  atMs: number;
  label: string;
  run(ctx: Ctx): WsEvent[];
}

const sec = (s: number): number => s * 1000;

function liveIsRunning(state: DemoState): boolean {
  return state.runs[IDS.liveRun]?.status === 'running';
}

const LIVE_ACTIVITY: Array<[number, (typeof LIVE_STAGES)[number], ActivityKind, string]> = [
  [2, 'pm', 'read', 'src/lib/format.ts'],
  [5, 'pm', 'search', 'dueAt'],
  [12, 'designer', 'read', 'src/index.css'],
  [16, 'designer', 'read', 'src/components/TodoItem.tsx'],
  [20, 'designer', 'search', 'badge'],
  [24, 'designer', 'read', 'src/components/TodoList.tsx'],
  [33, 'backend', 'read', 'src/types.ts'],
  [37, 'backend', 'edit', 'src/types.ts'],
  [41, 'backend', 'read', 'src/store/todos.ts'],
  [45, 'backend', 'write', 'src/lib/deadline.ts'],
  [50, 'backend', 'edit', 'src/store/todos.ts'],
  [55, 'backend', 'write', 'src/components/DeadlineBadge.tsx'],
  [60, 'backend', 'edit', 'src/components/TodoItem.tsx'],
  [65, 'backend', 'run', 'npm run typecheck'],
  [70, 'backend', 'run', 'npm test'],
  [73, 'backend', 'edit', 'src/lib/deadline.ts'],
  [81, 'qa', 'read', 'src/lib/deadline.ts'],
  [86, 'qa', 'write', 'test/deadline.test.ts'],
  [91, 'qa', 'run', 'npm test -- deadline'],
  [96, 'qa', 'run', 'npm test'],
  [100, 'qa', 'run', 'npm run build'],
  [108, 'techlead', 'run', 'git diff --stat'],
  [112, 'techlead', 'read', 'src/lib/deadline.ts'],
  [116, 'techlead', 'run', 'npm test'],
];

const LIVE_HAND_OFFS: Record<string, { at: number; tokens: number; handOff: HandOff }> = {
  pm: { at: 8, tokens: 38_000, handOff: { summary: LIVE.plan } },
  designer: { at: 28, tokens: 52_000, handOff: { summary: LIVE.design } },
  backend: {
    at: 76,
    tokens: 214_000,
    handOff: {
      summary: LIVE.diffSummary,
      files: LIVE.diffFiles.map((path) => ({ path, isNew: path.includes('deadline') || path.includes('Badge') })),
      patch: LIVE.diffPatch,
    },
  },
  qa: { at: 103, tokens: 96_000, handOff: { summary: LIVE.testSummary } },
  techlead: { at: 120, tokens: 41_000, handOff: { summary: LIVE.review } },
};

/** When each live stage begins, in seconds. The first one is already going when the page opens. */
const LIVE_STAGE_START: Record<string, number> = { designer: 9, backend: 29, qa: 77, techlead: 104 };

/** Things a teammate looks at, in order, for work the script has nothing specific about. */
const GENERIC_ACTIVITY: Record<string, Array<[ActivityKind, string]>> = {
  pm: [
    ['read', 'README.md'],
    ['search', 'useState'],
    ['read', 'package.json'],
    ['read', 'src/App.tsx'],
  ],
  designer: [
    ['read', 'src/index.css'],
    ['read', 'src/App.tsx'],
    ['search', 'color'],
    ['read', 'tailwind.config.js'],
  ],
  frontend: [
    ['read', 'src/App.tsx'],
    ['edit', 'src/App.tsx'],
    ['write', 'src/components/Tag.tsx'],
    ['run', 'npm run typecheck'],
  ],
  backend: [
    ['read', 'src/routes/index.ts'],
    ['edit', 'src/routes/index.ts'],
    ['run', 'npm test'],
  ],
  qa: [
    ['read', 'src/App.tsx'],
    ['write', 'test/app.test.ts'],
    ['run', 'npm test'],
  ],
  techlead: [
    ['run', 'git diff --stat'],
    ['read', 'src/App.tsx'],
    ['run', 'npm test'],
  ],
};

/** One more line of activity for whoever is working on the follow-up run. */
function followActivity(ctx: Ctx): WsEvent[] {
  const runId = ctx.state.followRunId;
  if (!runId || ctx.state.runs[runId]?.status !== 'running') return [];
  const stage = runningStage(ctx.state, runId);
  if (!stage) return [];
  const script = GENERIC_ACTIVITY[stage.stage] ?? GENERIC_ACTIVITY.pm;
  const done = (ctx.state.activity[runId] ?? []).filter((a) => a.stage === stage.stage).length;
  const [kind, target] = script[done % script.length];
  return addActivity(ctx, runId, stage.stage, kind, target);
}

function followFinishStage(ctx: Ctx): WsEvent[] {
  const runId = ctx.state.followRunId;
  if (!runId || ctx.state.runs[runId]?.status !== 'running') return [];
  const stage = runningStage(ctx.state, runId);
  if (!stage) return [];
  const task = ctx.state.tasks.find((t) => t.runId === runId);
  return finishStage(ctx, runId, stage.stage, defaultHandOff(stage.stage, task), 60_000);
}

function followBeginStage(ctx: Ctx): WsEvent[] {
  const runId = ctx.state.followRunId;
  if (!runId || ctx.state.runs[runId]?.status !== 'running') return [];
  const next = nextPendingStage(ctx.state, runId);
  return next ? beginStage(ctx, runId, next.stage) : [];
}

function followStart(ctx: Ctx): WsEvent[] {
  const { state } = ctx;
  if (state.tasks.some((t) => t.status === 'running')) return [];
  const task = nextPendingTask(state);
  if (!task) return [];
  const events = startTask(ctx, task);
  state.followRunId = task.runId;
  const first = task.runId ? nextPendingStage(state, task.runId) : undefined;
  if (task.runId && first) events.push(...beginStage(ctx, task.runId, first.stage));
  return events;
}

export function buildScenario(): ScenarioStep[] {
  const steps: ScenarioStep[] = [];

  for (const [at, stage, kind, target] of LIVE_ACTIVITY) {
    steps.push({
      atMs: sec(at),
      label: `활동 · ${stage} · ${kind}`,
      run: (ctx) => (liveIsRunning(ctx.state) ? addActivity(ctx, IDS.liveRun, stage, kind, target) : []),
    });
  }

  for (const stage of LIVE_STAGES) {
    const handOff = LIVE_HAND_OFFS[stage];
    steps.push({
      atMs: sec(handOff.at),
      label: `${stage} 끝`,
      run: (ctx) => {
        const record = ctx.state.stages[IDS.liveRun]?.find((r) => r.stage === stage);
        if (!liveIsRunning(ctx.state) || record?.status !== 'running') return [];
        return finishStage(ctx, IDS.liveRun, stage, handOff.handOff, handOff.tokens);
      },
    });
    const startAt = LIVE_STAGE_START[stage];
    if (startAt !== undefined) {
      steps.push({
        atMs: sec(startAt),
        label: `${stage} 시작`,
        run: (ctx) => (liveIsRunning(ctx.state) ? beginStage(ctx, IDS.liveRun, stage) : []),
      });
    }
  }

  steps.push({
    atMs: sec(122),
    label: '실행 끝',
    run: (ctx) => (liveIsRunning(ctx.state) ? finishRun(ctx, IDS.liveRun) : []),
  });

  steps.push({ atMs: sec(126), label: '다음 일 시작', run: followStart });
  for (const at of [129, 133, 137, 146, 150, 154, 158, 167, 171, 175]) {
    steps.push({ atMs: sec(at), label: '다음 일 · 활동', run: followActivity });
  }
  steps.push({ atMs: sec(141), label: '다음 일 · 단계 끝', run: followFinishStage });
  steps.push({ atMs: sec(142), label: '다음 일 · 단계 시작', run: followBeginStage });
  steps.push({ atMs: sec(162), label: '다음 일 · 단계 끝', run: followFinishStage });
  steps.push({ atMs: sec(163), label: '다음 일 · 단계 시작', run: followBeginStage });

  return steps.sort((a, b) => a.atMs - b.atMs);
}

/**
 * What the dashboard needs to hear after the story starts over: the first
 * task is running again, the rest are back in the queue, the planner is busy.
 */
export function resetEvents(state: DemoState, now: number): WsEvent[] {
  const task = taskById(state, IDS.liveTask);
  const run = state.runs[IDS.liveRun];
  if (!task || !run) return [];
  const pm = state.stages[IDS.liveRun]?.find((r) => r.stage === 'pm');
  return [
    { type: 'task-updated', taskId: task.id, status: task.status, updatedAt: task.updatedAt },
    {
      type: 'run-started',
      runId: run.id,
      preset: run.preset,
      task: run.task,
      tokenBudget: run.tokenBudget,
      costBudgetUsd: run.costBudgetUsd,
      createdAt: run.createdAt,
      stages: [...LIVE_STAGES],
    },
    {
      type: 'stage-started',
      runId: run.id,
      stage: 'pm',
      agent: 'pm',
      status: 'running',
      startedAt: pm?.startedAt ?? iso(now),
    },
    {
      type: 'quota-updated',
      windowTokensUsed: state.quota.claudeTokens,
      windowResetAt: windowOf(state, now).resetAt,
      sleeping: false,
    },
  ];
}
