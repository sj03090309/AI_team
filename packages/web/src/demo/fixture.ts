import type {
  ActivityKind,
  Artifact,
  ArtifactType,
  Run,
  RunStatus,
  StageRecord,
  StageStatus,
  Task,
  TaskEngine,
  TaskStatus,
} from '@aiteam/shared';
import {
  FAILED,
  IDEAS,
  LESSONS,
  LIVE,
  NEEDS_REVIEW,
  PLAN_APPROVAL,
  SHORT,
  TRENDS,
} from './content';
import {
  ARTIFACT_FOR_STAGE,
  COMMITTING_STAGES,
  type DemoState,
} from './state';
import { DAY, HOUR, MIN, fakeSha, folderName, iso, syntheticPatch } from './util';

/**
 * The demo's starting data. Everything is made up: generic example projects
 * under /demo, generic task titles, commit ids derived from the run name.
 * Times are relative to `now`, so the page always looks current.
 */

export const DEMO_FOLDERS = [
  '/demo/todo-app',
  '/demo/blog',
  '/demo/shop-api',
  '/demo/recipe-book',
  '/demo/habit-tracker',
] as const;

const DISCOVERED_FOLDERS = ['/demo/photo-gallery', '/demo/chat-bot'] as const;

/** Ids the scenario and the tests refer to. */
export const IDS = {
  liveTask: 't-todo-deadline',
  liveRun: 'run-todo-deadline',
  nextTask: 't-blog-tags',
  paging: 't-shop-paging',
  blockedTask: 't-habit-reminder',
  planTask: 't-recipe-shopping',
  planRun: 'run-recipe-shopping',
  reviewTask: 't-shop-price',
  reviewRun: 'run-shop-price',
  failedTask: 't-habit-chart',
  failedRun: 'run-habit-chart',
  mergedTask: 't-todo-check',
  openPrTask: 't-recipe-cards',
  openPrRun: 'run-recipe-cards',
  steerNote: 1,
} as const;

/** The five hand-offs of the live run, in order. */
export const LIVE_STAGES = ['pm', 'designer', 'backend', 'qa', 'techlead'] as const;

const TOKEN_BUDGET = 4_000_000;
const COST_BUDGET_USD = 20;

interface FileSpec {
  path: string;
  isNew?: boolean;
}

interface StageSpec {
  stage: string;
  /** Minutes the stage took. */
  min: number;
  status?: StageStatus;
  /** Overrides the default artifact text (and makes an artifact even for a failed stage). */
  summary?: string;
}

interface HistorySpec {
  id: string;
  title: string;
  prompt: string;
  folder: string;
  engine: TaskEngine;
  preset: string;
  stages: StageSpec[];
  taskStatus: TaskStatus;
  runStatus: RunStatus;
  /** Minutes before now that the run ended or stopped. */
  endedAgoMin: number;
  files: FileSpec[];
  testFile: string;
  keyword: string;
  tokensUsed: number;
  summaries?: Partial<Record<ArtifactType, string>>;
  pr?: { number: number; merged: boolean };
  reason?: string;
  isolated?: boolean;
  planFirst?: boolean;
  holdPlan?: boolean;
  parentTaskId?: string;
}

const DEFAULT_SUMMARY: Record<ArtifactType, (s: HistorySpec) => string> = {
  plan: (s) => `## 무엇을 만들까요\n${s.title}\n\n## 끝났다고 볼 기준\n- 예전 화면과 데이터가 그대로 동작해요.`,
  design: () => '## 화면 모양\n- 기존 화면과 같은 색과 간격을 써요.\n- 글씨가 길어도 줄이 바뀌고 화면 밖으로 나가지 않아요.',
  diff: (s) => `${s.files.length}개 파일을 고치거나 새로 만들었어요.`,
  'ui-diff': (s) => `${s.files.length}개 파일을 고치거나 새로 만들었어요. 좁은 화면에서도 확인했어요.`,
  review: () => '## 판정: 승인\n핵심 근거: 요청한 대로 동작하고 테스트가 통과해요.',
  'security-review': () => '## 점검 결과\n- 눈에 띄는 문제는 없었어요.',
  'test-result': () => '## 결과\n- 새로 만든 테스트가 모두 통과했어요.',
  rework: (s) => `지적받은 부분을 고쳤어요. (${s.files.length}개 파일)`,
  direction: () => '## 방향 확인\n원하던 방향과 맞아요.',
  'test-fix': (s) => `서버가 돌린 테스트가 통과하도록 고쳤어요. (${s.files.length}개 파일)`,
};

function stageActivity(stage: string, s: HistorySpec): Array<[ActivityKind, string]> {
  const first = s.files[0]?.path ?? 'README.md';
  const last = s.files[s.files.length - 1]?.path ?? first;
  switch (stage) {
    case 'pm':
      return [
        ['search', s.keyword],
        ['read', 'README.md'],
        ['read', first],
        ['read', 'package.json'],
      ];
    case 'designer':
      return [
        ['read', 'src/index.css'],
        ['read', first],
        ['search', 'color'],
      ];
    case 'backend':
    case 'frontend':
    case 'devops':
      return [
        ['read', first],
        ...s.files.map((f): [ActivityKind, string] => [f.isNew ? 'write' : 'edit', f.path]),
        ['run', 'npm run typecheck'],
        ['run', 'npm test'],
      ];
    case 'qa':
      return [
        ['read', first],
        ['write', s.testFile],
        ['run', 'npm test'],
        ['run', 'npm run build'],
      ];
    case 'techlead':
      return [
        ['run', 'git diff --stat'],
        ['read', first],
        ['read', last],
        ['run', 'npm test'],
      ];
    default:
      return [['read', first]];
  }
}

/** Adds one finished (or stopped) run, its task, stage records, hand-offs and activity. */
function addHistory(state: DemoState, now: number, spec: HistorySpec): void {
  const taskId = `t-${spec.id}`;
  const runId = `run-${spec.id}`;
  const endMs = now - spec.endedAgoMin * MIN;
  const totalMin = spec.stages.reduce((n, s) => (s.status === 'pending' ? n : n + s.min), 0);
  const startMs = endMs - totalMin * MIN;
  const folder = folderName(spec.folder);

  const records: StageRecord[] = [];
  const artifacts: Artifact[] = [];
  let cursor = startMs;
  let lastSha = fakeSha(`${runId}:base`);

  for (const s of spec.stages) {
    const status = s.status ?? 'completed';
    if (status === 'pending') {
      records.push({
        stage: s.stage,
        role: s.stage,
        status,
        startedAt: null,
        endedAt: null,
        commitSha: null,
        canRollbackTo: false,
      });
      continue;
    }
    const startedAt = cursor;
    const endedAt = cursor + s.min * MIN;
    cursor = endedAt;
    const commitSha = status === 'completed' && COMMITTING_STAGES.has(s.stage) ? fakeSha(`${runId}:${s.stage}`) : null;
    records.push({
      stage: s.stage,
      role: s.stage,
      status,
      startedAt: iso(startedAt),
      endedAt: iso(endedAt),
      commitSha,
      canRollbackTo: false,
    });

    const type = ARTIFACT_FOR_STAGE[s.stage];
    if (type && (status === 'completed' || s.summary)) {
      const summary = s.summary ?? spec.summaries?.[type] ?? DEFAULT_SUMMARY[type](spec);
      const isCode = type === 'diff' || type === 'ui-diff' || type === 'rework';
      const payload = isCode
        ? {
            summary,
            baseSha: lastSha,
            commitSha: commitSha ?? lastSha,
            filesChanged: spec.files.map((f) => f.path),
            patch: syntheticPatch(spec.files, runId),
          }
        : { summary };
      state.counters.artifact += 1;
      artifacts.push({
        id: `a-${runId}-${s.stage}`,
        runId,
        type,
        producedBy: s.stage,
        parentIds: artifacts.length > 0 ? [artifacts[artifacts.length - 1].id] : [],
        createdAt: iso(endedAt),
        payload,
      });
    }
    if (commitSha) lastSha = commitSha;

    const gap = (endedAt - startedAt) / (stageActivity(s.stage, spec).length + 1);
    stageActivity(s.stage, spec).forEach(([kind, target], i) => {
      state.counters.activity += 1;
      state.activity[runId] ??= [];
      state.activity[runId].push({
        id: state.counters.activity,
        runId,
        stage: s.stage,
        role: s.stage,
        kind,
        target,
        at: iso(startedAt + gap * (i + 1)),
      });
    });
  }

  // A stage can be rolled back to when the run is not moving and a later stage left a commit.
  records.forEach((r, i) => {
    const laterCommit = records.slice(i + 1).some((x) => x.commitSha);
    r.canRollbackTo = spec.runStatus !== 'running' && r.status === 'completed' && laterCommit;
  });

  const pr = spec.pr;
  const run: Run = {
    id: runId,
    preset: spec.preset,
    task: spec.prompt,
    status: spec.runStatus,
    tokenBudget: TOKEN_BUDGET,
    costBudgetUsd: COST_BUDGET_USD,
    tokensUsed: spec.tokensUsed,
    costUsedUsd: 0,
    currentStage: null,
    prNumber: pr?.number ?? null,
    prUrl: pr ? `https://example.com/demo/${folder}/pull/${pr.number}` : null,
    prBranch: pr ? `aiteam/${spec.id}` : null,
    prMergedAt: pr?.merged ? iso(endMs + 30 * MIN) : null,
    lastPauseReason: spec.reason ?? null,
    createdAt: iso(startMs),
    updatedAt: iso(endMs),
  };
  state.runs[runId] = run;
  state.stages[runId] = records;
  state.artifacts[runId] = artifacts;

  state.counters.task += 1;
  state.tasks.push({
    id: taskId,
    title: spec.title,
    prompt: spec.prompt,
    preset: 'auto',
    workspacePath: spec.folder,
    priority: 0,
    position: state.counters.task,
    status: spec.taskStatus,
    runId,
    parentTaskId: spec.parentTaskId ?? null,
    engine: spec.engine,
    planFirst: spec.planFirst ?? false,
    isolated: spec.isolated ?? false,
    holdReason: spec.holdPlan ? 'plan-approval' : null,
    createdAt: iso(startMs - 20 * MIN),
    updatedAt: iso(endMs),
  });
}

function addPending(
  state: DemoState,
  now: number,
  p: { id: string; title: string; prompt: string; folder: string; engine: TaskEngine; createdAgoMin: number; priority?: number },
): void {
  state.counters.task += 1;
  state.tasks.push({
    id: p.id,
    title: p.title,
    prompt: p.prompt,
    preset: 'auto',
    workspacePath: p.folder,
    priority: p.priority ?? 0,
    position: state.counters.task,
    status: 'pending',
    runId: null,
    parentTaskId: null,
    engine: p.engine,
    planFirst: false,
    isolated: false,
    holdReason: null,
    createdAt: iso(now - p.createdAgoMin * MIN),
    updatedAt: iso(now - p.createdAgoMin * MIN),
  });
}

/** The run that is going on when the page opens: the planner has been at it for a while. */
function addLiveRun(state: DemoState, now: number): void {
  const runId = IDS.liveRun;
  const startMs = now - 155_000;
  const pmStart = now - 150_000;

  state.runs[runId] = {
    id: runId,
    preset: 'auto-fullstack-large',
    task: LIVE.prompt,
    status: 'running',
    tokenBudget: TOKEN_BUDGET,
    costBudgetUsd: COST_BUDGET_USD,
    tokensUsed: 96_000,
    costUsedUsd: 0,
    currentStage: 'pm',
    prNumber: null,
    prUrl: null,
    prBranch: null,
    prMergedAt: null,
    lastPauseReason: null,
    createdAt: iso(startMs),
    updatedAt: iso(now),
  };
  state.stages[runId] = LIVE_STAGES.map((stage, i) => ({
    stage,
    role: stage,
    status: i === 0 ? 'running' : 'pending',
    startedAt: i === 0 ? iso(pmStart) : null,
    endedAt: null,
    commitSha: null,
    canRollbackTo: false,
  }));
  state.artifacts[runId] = [];

  const earlier: Array<[number, ActivityKind, string]> = [
    [140, 'search', '마감'],
    [128, 'read', 'README.md'],
    [101, 'read', 'src/types.ts'],
    [77, 'read', 'src/store/todos.ts'],
    [42, 'read', 'src/components/TodoItem.tsx'],
    [15, 'search', 'Notification'],
  ];
  state.activity[runId] = earlier.map(([agoSec, kind, target]) => {
    state.counters.activity += 1;
    return {
      id: state.counters.activity,
      runId,
      stage: 'pm',
      role: 'pm',
      kind,
      target,
      at: iso(now - agoSec * 1000),
    };
  });

  state.counters.steer += 1;
  state.steer[runId] = [
    {
      id: IDS.steerNote,
      runId,
      text: LIVE.steerText,
      createdAt: iso(now - 60_000),
      consumedAt: null,
      consumedStage: null,
    },
  ];

  state.counters.task += 1;
  state.tasks.push({
    id: IDS.liveTask,
    title: LIVE.title,
    prompt: LIVE.prompt,
    preset: 'auto',
    workspacePath: '/demo/todo-app',
    priority: 0,
    position: state.counters.task,
    status: 'running',
    runId,
    parentTaskId: null,
    engine: 'claude',
    planFirst: false,
    isolated: false,
    holdReason: null,
    createdAt: iso(now - 40 * MIN),
    updatedAt: iso(now - 155_000),
  });
}

export function createFixture(now: number, bootAt: number = now): DemoState {
  const state: DemoState = {
    bootAt,
    tasks: [],
    runs: {},
    stages: {},
    artifacts: {},
    activity: {},
    steer: {},
    backlog: [],
    lessons: [],
    trends: [],
    recentWorkspaces: [...DEMO_FOLDERS],
    discoveredWorkspaces: [...DISCOVERED_FOLDERS],
    quota: { claudeTokens: 2_350_000, codexTokens: 860_000 },
    typicalRunMinutes: 14,
    counters: { task: 0, activity: 0, steer: 0, artifact: 0, run: 0 },
    followRunId: null,
  };

  // Oldest first, so `position` reads like the order they were queued in.
  addHistory(state, now, {
    id: 'shop-list',
    title: '상품 목록 API 만들기',
    prompt: '상품을 목록으로 내려주는 API를 만들어줘',
    folder: '/demo/shop-api',
    engine: 'claude',
    preset: 'auto-backend-large',
    stages: [
      { stage: 'pm', min: 3 },
      { stage: 'backend', min: 9 },
      { stage: 'qa', min: 5 },
      { stage: 'techlead', min: 3 },
    ],
    taskStatus: 'completed',
    runStatus: 'completed',
    endedAgoMin: 4300,
    files: [
      { path: 'src/routes/products.ts', isNew: true },
      { path: 'src/db/products.ts', isNew: true },
      { path: 'src/app.ts' },
    ],
    testFile: 'test/products.test.ts',
    keyword: 'products',
    tokensUsed: 612_000,
    summaries: { plan: SHORT.shopListPlan, 'test-result': SHORT.shopListTest, review: SHORT.shopListReview },
    pr: { number: 2, merged: true },
  });

  addHistory(state, now, {
    id: 'todo-check',
    title: '할 일 체크하면 취소선',
    prompt: '할 일을 누르면 완료로 바뀌고 취소선이 그어지게 해줘',
    folder: '/demo/todo-app',
    engine: 'claude',
    preset: 'auto-ui-medium',
    stages: [
      { stage: 'pm', min: 2 },
      { stage: 'frontend', min: 7 },
      { stage: 'techlead', min: 3 },
    ],
    taskStatus: 'completed',
    runStatus: 'completed',
    endedAgoMin: 4000,
    files: [{ path: 'src/components/TodoItem.tsx' }, { path: 'src/index.css' }],
    testFile: 'test/todoItem.test.tsx',
    keyword: '체크',
    tokensUsed: 284_000,
    summaries: { plan: SHORT.todoCheckPlan, review: SHORT.todoCheckReview },
    pr: { number: 7, merged: true },
  });

  addHistory(state, now, {
    id: 'todo-dark',
    title: '다크 모드 켜고 끄기',
    prompt: '화면 오른쪽 위에서 어두운 화면과 밝은 화면을 바꿀 수 있게 해줘',
    folder: '/demo/todo-app',
    engine: 'codex',
    preset: 'auto-ui-large',
    stages: [
      { stage: 'pm', min: 3 },
      { stage: 'designer', min: 5 },
      { stage: 'frontend', min: 10 },
      { stage: 'qa', min: 5 },
      { stage: 'techlead', min: 3 },
    ],
    taskStatus: 'completed',
    runStatus: 'completed',
    endedAgoMin: 360,
    files: [
      { path: 'src/components/ThemeToggle.tsx', isNew: true },
      { path: 'src/theme.ts', isNew: true },
      { path: 'src/index.css' },
    ],
    testFile: 'test/theme.test.ts',
    keyword: 'theme',
    tokensUsed: 735_000,
    summaries: { plan: SHORT.todoDarkPlan, design: SHORT.todoDarkDesign, review: SHORT.todoDarkReview },
    pr: { number: 8, merged: true },
    parentTaskId: 't-todo-check',
  });

  addHistory(state, now, {
    id: 'blog-readtime',
    title: '글에 읽는 시간 표시',
    prompt: '글 제목 아래에 읽는 데 걸리는 시간을 보여줘',
    folder: '/demo/blog',
    engine: 'codex',
    preset: 'auto-ui-medium',
    stages: [
      { stage: 'pm', min: 2 },
      { stage: 'frontend', min: 6 },
      { stage: 'techlead', min: 3 },
    ],
    taskStatus: 'completed',
    runStatus: 'completed',
    endedAgoMin: 1560,
    files: [{ path: 'src/lib/readingTime.ts', isNew: true }, { path: 'src/components/PostHeader.tsx' }],
    testFile: 'test/readingTime.test.ts',
    keyword: '읽는 시간',
    tokensUsed: 241_000,
    summaries: { plan: SHORT.blogReadPlan, review: SHORT.blogReadReview },
    pr: { number: 4, merged: true },
    isolated: true,
  });

  addHistory(state, now, {
    id: 'recipe-cards',
    title: '레시피 카드 목록',
    prompt: '레시피를 사진이 있는 카드 모양으로 목록에 보여줘',
    folder: '/demo/recipe-book',
    engine: 'claude',
    preset: 'auto-ui-medium',
    stages: [
      { stage: 'pm', min: 2 },
      { stage: 'frontend', min: 8 },
      { stage: 'techlead', min: 3 },
    ],
    taskStatus: 'completed',
    runStatus: 'completed',
    endedAgoMin: 540,
    files: [{ path: 'src/components/RecipeCard.tsx', isNew: true }, { path: 'src/pages/RecipeList.tsx' }],
    testFile: 'test/recipeCard.test.tsx',
    keyword: '레시피',
    tokensUsed: 326_000,
    summaries: { plan: SHORT.recipeCardsPlan, review: SHORT.recipeCardsReview },
    pr: { number: 3, merged: false },
  });

  addHistory(state, now, {
    id: 'shop-price',
    title: NEEDS_REVIEW.title,
    prompt: NEEDS_REVIEW.prompt,
    folder: '/demo/shop-api',
    engine: 'claude',
    preset: 'auto-backend-large',
    stages: [
      { stage: 'pm', min: 3 },
      { stage: 'backend', min: 10 },
      { stage: 'qa', min: 6 },
      { stage: 'techlead', min: 4 },
    ],
    taskStatus: 'needs-review',
    runStatus: 'completed',
    endedAgoMin: 300,
    files: [{ path: 'src/routes/search.ts' }, { path: 'src/lib/priceFilter.ts', isNew: true }],
    testFile: 'test/search.test.ts',
    keyword: 'price',
    tokensUsed: 688_000,
    summaries: { review: NEEDS_REVIEW.review },
    reason: `팀장이 수정을 요구했어요 — ${NEEDS_REVIEW.reasonGist}`,
  });

  addHistory(state, now, {
    id: 'habit-chart',
    title: FAILED.title,
    prompt: FAILED.prompt,
    folder: '/demo/habit-tracker',
    engine: 'codex',
    preset: 'auto-ui-large',
    stages: [
      { stage: 'pm', min: 3 },
      { stage: 'designer', min: 4 },
      { stage: 'frontend', min: 11 },
      { stage: 'qa', min: 8, status: 'failed', summary: FAILED.testSummary },
      { stage: 'techlead', min: 3, status: 'pending' },
    ],
    taskStatus: 'failed',
    runStatus: 'failed',
    endedAgoMin: 420,
    files: [{ path: 'src/components/WeeklyChart.tsx', isNew: true }, { path: 'src/lib/weekRange.ts', isNew: true }],
    testFile: 'test/weeklyChart.test.tsx',
    keyword: '달성률',
    tokensUsed: 802_000,
    reason: FAILED.reason,
  });

  addHistory(state, now, {
    id: 'recipe-shopping',
    title: PLAN_APPROVAL.title,
    prompt: PLAN_APPROVAL.prompt,
    folder: '/demo/recipe-book',
    engine: 'codex',
    preset: 'auto-ui-medium',
    stages: [
      { stage: 'pm', min: 4 },
      { stage: 'frontend', min: 8, status: 'pending' },
      { stage: 'techlead', min: 3, status: 'pending' },
    ],
    taskStatus: 'paused',
    runStatus: 'paused',
    endedAgoMin: 120,
    files: [{ path: 'src/components/ShoppingList.tsx', isNew: true }, { path: 'src/lib/mergeIngredients.ts', isNew: true }],
    testFile: 'test/mergeIngredients.test.ts',
    keyword: '재료',
    tokensUsed: 74_000,
    summaries: { plan: PLAN_APPROVAL.plan },
    reason: '계획을 먼저 보여드리려고 멈췄어요 — 괜찮으면 승인해 주세요',
    planFirst: true,
    holdPlan: true,
  });

  addPending(state, now, {
    id: IDS.blockedTask,
    title: '알림 시간 바꾸는 설정',
    prompt: '습관 알림이 울리는 시간을 설정 화면에서 바꿀 수 있게 해줘',
    folder: '/demo/habit-tracker',
    engine: 'codex',
    createdAgoMin: 360,
  });

  addLiveRun(state, now);

  addPending(state, now, {
    id: IDS.nextTask,
    title: '글 목록 태그로 거르기',
    prompt: '글 목록 위에 태그 버튼을 넣고, 누르면 그 태그가 붙은 글만 보이게 해줘',
    folder: '/demo/blog',
    engine: 'codex',
    createdAgoMin: 30,
    priority: 1,
  });
  addPending(state, now, {
    id: IDS.paging,
    title: '주문 목록 페이지 나누기',
    prompt: '주문 목록 API가 한 번에 너무 많이 내려주지 않게 페이지를 나눠줘',
    folder: '/demo/shop-api',
    engine: 'claude',
    createdAgoMin: 20,
  });

  state.backlog = IDEAS.map((idea, i) => ({
    id: `b-${i + 1}`,
    title: idea.title,
    detail: idea.detail,
    source: idea.source,
    runId: null,
    workspacePath: idea.workspace,
    status: 'open' as const,
    taskId: null,
    createdAt: iso(now - (6 + i * 5) * HOUR),
    updatedAt: iso(now - (6 + i * 5) * HOUR),
  }));

  state.lessons = LESSONS.map((l, i) => ({
    text: l.text,
    source: l.source,
    at: iso(now - (i < 2 ? (3 + i * 4) * HOUR : (2 + i) * DAY)),
    hits: l.hits,
    roles: [...l.roles],
    workspacePath: l.workspace,
  }));

  state.trends = TRENDS.map((t, i) => ({
    role: t.role,
    notes: t.notes.map((n) => ({ text: n.text, stance: n.stance, reason: n.reason })),
    studiedAt: iso(now - (8 + i * 3) * HOUR),
  }));

  return state;
}
