import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, mock, test } from 'node:test';
import { activityEntrySchema, wsEventSchema, type Task, type WsEvent } from '@aiteam/shared';
import { BANNER_TEXT } from '../src/demo/banner';
import { createDemoEngine, type DemoEngine } from '../src/demo/engine';
import { IDS, createFixture } from '../src/demo/fixture';
import { installDemo } from '../src/demo/index';
import { createDemoFetch } from '../src/demo/network';
import { LOOP_MS, buildScenario, resetEvents } from '../src/demo/scenario';
import { createDemoWebSocket, isDemoSocketUrl } from '../src/demo/socket';

const T0 = Date.UTC(2026, 11, 6, 3, 0, 0);
const BASE = new URL('http://demo.test/');

/** An engine that does nothing on its own: tests drive it and read the events it sends. */
function quietEngine(clock: { now: number } = { now: T0 }): { engine: DemoEngine; events: WsEvent[] } {
  const engine = createDemoEngine({ now: () => clock.now, autoLoop: false, emitDelayMs: 0 });
  const events: WsEvent[] = [];
  engine.subscribe((event) => events.push(event));
  return { engine, events };
}

function demoFetch(engine: DemoEngine, passthrough?: typeof fetch): typeof fetch {
  return createDemoFetch(engine, { base: BASE, passthrough });
}

async function call(
  engine: DemoEngine,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await demoFetch(engine)(`${BASE.origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function parseAll(events: WsEvent[]): void {
  for (const event of events) {
    const parsed = wsEventSchema.safeParse(event);
    assert.ok(parsed.success, `이벤트가 계약에 맞지 않아요: ${JSON.stringify(event)} — ${parsed.success ? '' : parsed.error.message}`);
  }
}

// --- every GET the dashboard makes ------------------------------------------

const RUN = IDS.liveRun;
const TASK = IDS.liveTask;

/**
 * Each entry is a GET in api/client.ts: `shape` is the address text exactly as
 * client.ts writes it, `urls` are real addresses of that shape. The drift test
 * below fails when client.ts gains a GET that is not listed here.
 */
const GET_ENDPOINTS: Array<{ shape: string; urls: string[] }> = [
  { shape: '/runs/${id}', urls: [`/api/runs/${RUN}`] },
  { shape: '/runs/${id}/artifacts', urls: [`/api/runs/${RUN}/artifacts`, `/api/runs/${IDS.planRun}/artifacts`] },
  { shape: '/presets', urls: ['/api/presets'] },
  { shape: '/tasks', urls: ['/api/tasks'] },
  { shape: '/workspaces', urls: ['/api/workspaces'] },
  { shape: '/quota', urls: ['/api/quota'] },
  { shape: "/engines${refresh ? '?refresh=1' : ''}", urls: ['/api/engines', '/api/engines?refresh=1'] },
  { shape: '/trends', urls: ['/api/trends'] },
  { shape: '/lessons', urls: ['/api/lessons'] },
  { shape: '/backlog', urls: ['/api/backlog'] },
  { shape: '/counts', urls: ['/api/counts'] },
  { shape: '/tasks/${taskId}/delete-info', urls: [`/api/tasks/${TASK}/delete-info`] },
  { shape: '/tasks/${taskId}/local-merge', urls: [`/api/tasks/${TASK}/local-merge`] },
  { shape: '/runs/${runId}/activity?limit=${limit}', urls: [`/api/runs/${RUN}/activity?limit=200`] },
  { shape: '/runs/${runId}/steer', urls: [`/api/runs/${RUN}/steer`] },
  { shape: '/questions', urls: ['/api/questions'] },
  { shape: '/runs/${runId}/questions', urls: [`/api/runs/${RUN}/questions`] },
  { shape: '/forecast', urls: ['/api/forecast'] },
  { shape: '/runs/${runId}/stages', urls: [`/api/runs/${RUN}/stages`, `/api/runs/${IDS.failedRun}/stages`] },
  { shape: '/usage-yield', urls: ['/api/usage-yield'] },
  { shape: '/workspace-settings?path=${encodeURIComponent(path)}', urls: ['/api/workspace-settings?path=%2Fdemo%2Ftodo-app'] },
  { shape: '/runs/${encodeURIComponent(runId)}/captures', urls: [`/api/runs/${RUN}/captures`] },
  { shape: '/runs/${encodeURIComponent(runId)}/test-gate', urls: [`/api/runs/${RUN}/test-gate`] },
  {
    shape: '/runs/${encodeURIComponent(runId)}/verification',
    urls: [`/api/runs/${IDS.reviewRun}/verification`, `/api/runs/${RUN}/verification`],
  },
];

describe('demo: GET endpoints', () => {
  test('every GET in client.ts is on the list', () => {
    const source = readFileSync(new URL('../src/api/client.ts', import.meta.url), 'utf8');
    const inClient = [...source.matchAll(/fetch\(`\$\{API_BASE\}([^`]*)`\)/g)].map((m) => m[1]).sort();
    const listed = GET_ENDPOINTS.map((e) => e.shape).sort();
    assert.deepEqual(inClient, listed, 'client.ts에 GET이 늘거나 줄었어요 — 데모 목록과 src/demo/api.ts를 같이 고쳐 주세요');
  });

  test('each one answers 2xx JSON', async () => {
    const { engine } = quietEngine();
    for (const { urls } of GET_ENDPOINTS) {
      for (const url of urls) {
        const res = await demoFetch(engine)(`${BASE.origin}${url}`);
        assert.ok(res.status >= 200 && res.status < 300, `${url} → ${res.status}`);
        assert.match(res.headers.get('content-type') ?? '', /json/, url);
        await res.json();
      }
    }
  });

  test('an unknown address is a clear 404, not a hang', async () => {
    const { engine } = quietEngine();
    const { status, body } = await call(engine, 'GET', '/api/nothing-here');
    assert.equal(status, 404);
    assert.match(body.error, /데모에는 없는/);
  });
});

describe('demo: verification (M62)', () => {
  test('there is an example of each level, each on a task that stopped with a result', async () => {
    const { engine } = quietEngine();
    const { body } = await call(engine, 'GET', '/api/tasks');
    const levels = new Set<string>();
    for (const task of body.tasks as Task[]) {
      if (!task.runId) continue;
      const { body: answer } = await call(engine, 'GET', `/api/runs/${task.runId}/verification`);
      if (!answer.verification) continue;
      assert.ok(task.status === 'completed' || task.status === 'needs-review', `${task.id} ${task.status}`);
      assert.equal(answer.verification.runId, task.runId);
      levels.add(answer.verification.level);
      // The list's state and the record's level never disagree.
      assert.equal(answer.verification.level === 'needs-review', task.status === 'needs-review', task.id);
    }
    assert.deepEqual([...levels].sort(), ['needs-review', 'unverified', 'verified']);
  });

  test('a run that is still going has no record yet', async () => {
    const { engine } = quietEngine();
    const { body } = await call(engine, 'GET', `/api/runs/${RUN}/verification`);
    assert.deepEqual(body, { verification: null });
  });
});

describe('demo: fixture', () => {
  test('covers every task state the dashboard shows', async () => {
    const { engine } = quietEngine();
    const { body } = await call(engine, 'GET', '/api/tasks');
    const tasks: Task[] = body.tasks;
    const by = (status: Task['status']) => tasks.filter((t) => t.status === status);

    assert.ok(tasks.length >= 11 && tasks.length <= 14, `할 일 ${tasks.length}개`);
    assert.equal(by('running').length, 1);
    assert.ok(by('pending').length >= 2);
    const paused = by('paused');
    assert.equal(paused.length, 1);
    assert.equal(paused[0].holdReason, 'plan-approval');
    assert.equal(by('needs-review').length, 1);
    assert.equal(by('failed').length, 1);
    assert.ok(by('completed').length >= 3);
    assert.ok(tasks.some((t) => t.isolated === true));
    assert.ok(tasks.some((t) => t.planFirst === true));

    const folders = new Set(tasks.map((t) => t.workspacePath));
    assert.ok(folders.size >= 4 && folders.size <= 5, `폴더 ${folders.size}개`);

    const merged = by('completed').filter((t) => body.runs[t.runId ?? '']?.prMergedAt);
    assert.ok(merged.length >= 3, '합쳐진 PR이 있는 끝난 일');
    assert.ok(body.blockedTaskIds.length >= 1, '막혀 있는 일');
  });

  test('quota has an open five-hour window and both engines are ready', async () => {
    const { engine } = quietEngine();
    const quota = (await call(engine, 'GET', '/api/quota')).body;
    assert.ok(Date.parse(quota.windowStartedAt) < T0);
    assert.ok(Date.parse(quota.windowResetAt) > T0);
    assert.equal(Date.parse(quota.windowResetAt) - Date.parse(quota.windowStartedAt), 5 * 3_600_000);
    assert.equal(quota.sleeping, false);
    assert.equal(quota.authHalt, null);

    const engines = (await call(engine, 'GET', '/api/engines')).body;
    assert.deepEqual(engines, { claude: { ready: true, reason: null }, codex: { ready: true, reason: null } });
  });

  test('forecast, stages, activity and hand-offs are filled in', async () => {
    const { engine } = quietEngine();
    const forecast = (await call(engine, 'GET', '/api/forecast')).body;
    assert.ok(forecast.etaAt);
    assert.ok(forecast.remainingTasks >= 4);

    const { tasks } = (await call(engine, 'GET', '/api/tasks')).body as { tasks: Task[] };
    for (const t of tasks.filter((x) => x.runId)) {
      const stages = (await call(engine, 'GET', `/api/runs/${t.runId}/stages`)).body.stages;
      assert.ok(stages.length > 0, t.id);
      for (const s of stages) {
        if (s.commitSha) assert.match(s.commitSha, /^[0-9a-f]{40}$/);
      }
      const entries = (await call(engine, 'GET', `/api/runs/${t.runId}/activity`)).body.entries;
      for (const e of entries) assert.ok(activityEntrySchema.safeParse(e).success);
      if (t.status === 'completed') assert.ok(entries.length > 0, `${t.id}에 작업 기록이 있어야 해요`);
    }

    const plan = (await call(engine, 'GET', `/api/runs/${IDS.planRun}/artifacts`)).body.artifacts;
    assert.equal(plan[0].type, 'plan');
    assert.match(plan[0].payload.summary, /## 확인하고 싶은 것/);

    const steer = (await call(engine, 'GET', `/api/runs/${RUN}/steer`)).body.notes;
    assert.equal(steer.length, 1);
    assert.equal(steer[0].consumedAt, null);
  });

  test('team, ideas and lessons have content', async () => {
    const { engine } = quietEngine();
    assert.ok((await call(engine, 'GET', '/api/backlog')).body.backlog.length >= 3);
    assert.ok((await call(engine, 'GET', '/api/lessons')).body.lessons.length >= 3);
    assert.ok((await call(engine, 'GET', '/api/trends')).body.trends.length >= 2);
  });

  test('no real user paths anywhere — all of it lives under /demo', async () => {
    const { engine } = quietEngine();
    const state = createFixture(T0);
    assert.ok(!JSON.stringify(state).includes('/Users/'));
    for (const t of state.tasks) assert.ok(t.workspacePath.startsWith('/demo/'), t.workspacePath);

    // What the endpoints hand out, after the whole story has played.
    const clock = { now: T0 };
    const played = quietEngine(clock);
    for (const step of buildScenario()) {
      clock.now = T0 + step.atMs;
      played.engine.emit(step.run({ state: played.engine.state, now: () => clock.now }));
    }
    for (const e of [engine, played.engine]) {
      for (const { urls } of GET_ENDPOINTS) {
        for (const url of urls) {
          const res = await demoFetch(e)(`${BASE.origin}${url}`);
          const text = await res.text();
          assert.ok(!text.includes('/Users/'), url);
          assert.ok(!/\/home\/\w/.test(text), url);
        }
      }
    }
  });
});

// --- the story ---------------------------------------------------------------

function playStory(): { events: WsEvent[]; state: ReturnType<typeof createFixture> } {
  const state = createFixture(T0);
  const events: WsEvent[] = [];
  for (const step of buildScenario()) {
    events.push(...step.run({ state, now: () => T0 + step.atMs }));
  }
  return { events, state };
}

describe('demo: scenario', () => {
  test('steps are in order and fit inside one loop', () => {
    const steps = buildScenario();
    assert.ok(steps.length > 20);
    steps.forEach((s, i) => {
      assert.ok(s.atMs > 0 && s.atMs < LOOP_MS, s.label);
      if (i > 0) assert.ok(s.atMs >= steps[i - 1].atMs);
    });
    assert.ok(LOOP_MS >= 150_000 && LOOP_MS <= 210_000, '한 바퀴는 약 3분');
  });

  test('every event parses with wsEventSchema', () => {
    const { events } = playStory();
    assert.ok(events.length > 60);
    parseAll(events);
    parseAll(resetEvents(createFixture(T0), T0));
  });

  test('the live task goes through the whole team, in order', () => {
    const { events } = playStory();
    const live = events.filter((e) => ('runId' in e && e.runId === RUN) || (e.type === 'activity' && e.entry.runId === RUN));
    const started = live.filter((e) => e.type === 'stage-started').map((e) => (e as { stage: string }).stage);
    const completed = live.filter((e) => e.type === 'stage-completed').map((e) => (e as { stage: string }).stage);
    // 기획자는 화면을 열 때 이미 일하는 중이라 시작 이벤트는 그 다음 사람부터.
    assert.deepEqual(started, ['designer', 'backend', 'qa', 'techlead']);
    assert.deepEqual(completed, ['pm', 'designer', 'backend', 'qa', 'techlead']);

    const artifacts = live.filter((e) => e.type === 'artifact-created').map((e) => (e as { artifactType: string }).artifactType);
    assert.deepEqual(artifacts, ['plan', 'design', 'diff', 'test-result', 'review']);

    const kinds = new Set(live.filter((e) => e.type === 'activity').map((e) => (e as { entry: { kind: string } }).entry.kind));
    for (const kind of ['read', 'edit', 'write', 'run', 'search']) assert.ok(kinds.has(kind), kind);
  });

  test('a waiting note reaches the next teammate', () => {
    const { events, state } = playStory();
    const consumed = events.filter((e) => e.type === 'steer-consumed');
    assert.equal(consumed.length, 1);
    assert.deepEqual(consumed[0], { type: 'steer-consumed', runId: RUN, noteId: IDS.steerNote, stage: 'designer' });
    assert.equal(state.steer[RUN][0].consumedStage, 'designer');
  });

  test('it finishes, opens a pull request, then the next waiting task starts', () => {
    const { events, state } = playStory();
    const types = events.map((e) => e.type);
    const done = types.indexOf('run-completed');
    const next = types.indexOf('task-started');
    assert.ok(done !== -1 && next > done);
    assert.equal(state.tasks.find((t) => t.id === TASK)?.status, 'completed');
    assert.equal(state.runs[RUN].prNumber, 9);
    assert.equal(state.tasks.find((t) => t.id === IDS.nextTask)?.status, 'running');
    assert.equal(state.followRunId, 'run-blog-tags');
    assert.ok(events.some((e) => e.type === 'activity' && e.entry.runId === 'run-blog-tags'));
  });

  test('cancelling the live task makes the rest of the story a quiet no-op', async () => {
    const clock = { now: T0 };
    const { engine, events } = quietEngine(clock);
    const res = await call(engine, 'POST', `/api/tasks/${TASK}/cancel`);
    assert.deepEqual(res.body, { cancelled: true, requested: true });
    assert.deepEqual(
      events.map((e) => e.type),
      ['task-cancel-requested', 'run-completed', 'task-completed'],
    );
    const before = events.length;
    for (const step of buildScenario().filter((s) => s.atMs < 125_000)) {
      clock.now = T0 + step.atMs;
      assert.deepEqual(step.run({ state: engine.state, now: () => clock.now }), [], step.label);
    }
    assert.equal(events.length, before);
    parseAll(events);
  });

  test('after one loop it starts over from the top, and all of it parses', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: T0 });
    try {
      const engine = createDemoEngine({ autoLoop: true });
      const events: WsEvent[] = [];
      const stop = engine.subscribe((e) => events.push(e));

      mock.timers.tick(LOOP_MS - 1);
      assert.equal(engine.state.tasks.find((t) => t.id === TASK)?.status, 'completed');
      assert.equal(events.filter((e) => e.type === 'run-started').length, 1, '한 바퀴 동안 다음 일을 하나 시작해요');

      mock.timers.tick(2);
      assert.equal(engine.state.tasks.find((t) => t.id === TASK)?.status, 'running', '처음 상태로 돌아와요');
      assert.equal(engine.state.tasks.find((t) => t.id === IDS.nextTask)?.status, 'pending');
      const started = events.filter((e) => e.type === 'run-started');
      assert.equal(started.length, 2);
      assert.equal(started[1].runId, RUN);

      // And the second lap plays too, with its timers set up again.
      mock.timers.tick(LOOP_MS);
      assert.equal(events.filter((e) => e.type === 'run-completed').length, 2);
      parseAll(events);

      stop();
      assert.equal(engine.scheduler.pending, 0);
      engine.dispose();
    } finally {
      mock.timers.reset();
    }
  });

  test('the loop timers are cleaned up when the last listener leaves', () => {
    const engine = createDemoEngine({ autoLoop: true });
    const stop = engine.subscribe(() => {});
    assert.ok(engine.scheduler.pending > 20, '이야기가 예약돼 있어야 해요');
    const second = engine.subscribe(() => {});
    stop();
    assert.ok(engine.scheduler.pending > 20, '아직 듣는 사람이 있으면 계속돼요');
    second();
    assert.equal(engine.scheduler.pending, 0);
    engine.dispose();
  });
});

// --- buttons -----------------------------------------------------------------

describe('demo: buttons change the data and send matching events', () => {
  test('queueing a task shows up in the list and announces itself', async () => {
    const { engine, events } = quietEngine();
    const created = await call(engine, 'POST', '/api/tasks', {
      prompt: '로그인 화면에 비밀번호 보기 버튼을 넣어줘',
      workspacePath: '/demo/blog',
      engine: 'claude',
      planFirst: true,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'pending');
    assert.equal(created.body.engine, 'claude');
    assert.equal(created.body.planFirst, true);
    const listed = (await call(engine, 'GET', '/api/tasks')).body.tasks as Task[];
    assert.ok(listed.some((t) => t.id === created.body.id));
    assert.deepEqual(events.map((e) => e.type), ['task-queued']);
    parseAll(events);

    const bad = await call(engine, 'POST', '/api/tasks', { prompt: '', workspacePath: '/demo/blog' });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.error.length > 0);
  });

  test('submit-time check and 혼자 빠르게 (M59)', async () => {
    const { engine } = quietEngine();
    const pushy = await call(engine, 'POST', '/api/tasks/precheck', { prompt: '로그인 고치고 푸시해줘', solo: true });
    assert.equal(pushy.status, 200);
    assert.equal(pushy.body.stages.length, 1);
    assert.deepEqual(pushy.body.warnings.map((w: { code: string }) => w.code), ['push']);
    const planned = await call(engine, 'POST', '/api/tasks/precheck', { prompt: '로그인 고쳐줘', solo: true, planFirst: true });
    assert.equal(planned.body.stages[0], 'pm');
    assert.equal(planned.body.stages.length, 2);
    assert.deepEqual(planned.body.warnings, []);
    const named = await call(engine, 'POST', '/api/tasks/precheck', { prompt: '빌드 고쳐줘', preset: 'build-fix', solo: true });
    assert.equal(named.body.kind, null);
    assert.ok(named.body.stages.length > 1, '직접 고른 팀은 혼자 빠르게를 무시한다');
    assert.equal((await call(engine, 'POST', '/api/tasks/precheck', { prompt: ' ' })).status, 400);

    const created = await call(engine, 'POST', '/api/tasks', { prompt: '오타 고쳐줘', workspacePath: '/demo/blog', solo: true });
    assert.equal(created.body.solo, true);
    const batch = await call(engine, 'POST', '/api/tasks/batch', { prompts: ['하나'], workspacePath: '/demo/blog', solo: true });
    assert.equal(batch.body.tasks[0].solo, true);
    const off = await call(engine, 'PATCH', `/api/tasks/${created.body.id}`, { solo: false });
    assert.equal(off.body.solo, false);
    assert.equal((await call(engine, 'PATCH', `/api/tasks/${TASK}`, { solo: true })).status, 409);
  });

  test('batch, patch, delete, follow-up', async () => {
    const { engine, events } = quietEngine();
    const batch = await call(engine, 'POST', '/api/tasks/batch', { prompts: ['하나', '둘'], workspacePath: '/demo/blog' });
    assert.equal(batch.status, 201);
    assert.equal(batch.body.tasks.length, 2);

    const id = batch.body.tasks[0].id;
    const patched = await call(engine, 'PATCH', `/api/tasks/${id}`, { priority: 2, prompt: '하나 고침', isolated: true });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.priority, 2);
    assert.equal(patched.body.isolated, true);

    // Content can only change before the work starts.
    const late = await call(engine, 'PATCH', `/api/tasks/${TASK}`, { prompt: '늦었어요' });
    assert.equal(late.status, 409);

    const followUp = await call(engine, 'POST', `/api/tasks/${IDS.mergedTask}/follow-up`, { prompt: '이어서 알림도 넣어줘' });
    assert.equal(followUp.status, 201);
    assert.equal(followUp.body.parentTaskId, IDS.mergedTask);
    assert.equal(followUp.body.workspacePath, '/demo/todo-app');

    const removed = await call(engine, 'DELETE', `/api/tasks/${id}`);
    assert.equal(removed.status, 200);
    const listed = (await call(engine, 'GET', '/api/tasks')).body.tasks as Task[];
    assert.ok(!listed.some((t) => t.id === id));
    assert.equal((await call(engine, 'DELETE', `/api/tasks/${id}`)).status, 404);
    parseAll(events);
  });

  test('retry, accept, merge, cancel', async () => {
    const { engine, events } = quietEngine();
    const retry = await call(engine, 'POST', `/api/tasks/${IDS.failedTask}/retry`);
    assert.deepEqual(retry.body, { retrying: true, resumedRunId: IDS.failedRun });

    const accept = await call(engine, 'POST', `/api/tasks/${IDS.reviewTask}/accept`);
    assert.equal(accept.body.accepted, true);
    assert.match(accept.body.prUrl, /^https:\/\/example\.com\/demo\/shop-api\/pull\/\d+$/);
    assert.equal((await call(engine, 'POST', `/api/tasks/${IDS.reviewTask}/accept`)).status, 409);

    const merge = await call(engine, 'POST', `/api/runs/${IDS.openPrRun}/merge`);
    assert.equal(merge.status, 200);
    const run = (await call(engine, 'GET', `/api/runs/${IDS.openPrRun}`)).body;
    assert.ok(run.prMergedAt);
    assert.equal((await call(engine, 'POST', `/api/runs/${IDS.openPrRun}/merge`)).status, 409);

    const cancel = await call(engine, 'POST', `/api/tasks/${IDS.paging}/cancel`);
    assert.deepEqual(cancel.body, { cancelled: true });
    parseAll(events);
  });

  test('steering a running task is handed to the next teammate', async () => {
    const clock = { now: T0 };
    const { engine, events } = quietEngine(clock);
    const note = await call(engine, 'POST', `/api/runs/${RUN}/steer`, { text: '버튼은 작게 해 주세요' });
    assert.equal(note.status, 201);
    assert.equal(note.body.consumedAt, null);
    assert.equal((await call(engine, 'POST', `/api/runs/${RUN}/steer`, { text: '  ' })).status, 400);
    assert.equal((await call(engine, 'POST', `/api/runs/${IDS.openPrRun}/steer`, { text: '이미 끝났어요' })).status, 409);

    const steps = buildScenario();
    for (const step of steps.filter((s) => s.atMs <= 30_000)) {
      clock.now = T0 + step.atMs;
      engine.emit(step.run({ state: engine.state, now: () => clock.now }));
    }
    const consumed = events.filter((e) => e.type === 'steer-consumed');
    assert.equal(consumed.length, 2);
    const notes = (await call(engine, 'GET', `/api/runs/${RUN}/steer`)).body.notes;
    assert.ok(notes.every((n: { consumedStage: string | null }) => n.consumedStage === 'designer'));
    parseAll(events);
  });

  test('plan approval: approve and ask for changes', async () => {
    const { engine, events } = quietEngine();
    const revise = await call(engine, 'POST', `/api/tasks/${IDS.planTask}/revise-plan`, { feedback: '단위가 달라도 합쳐 주세요' });
    assert.deepEqual(revise.body, { revising: true });
    const artifacts = (await call(engine, 'GET', `/api/runs/${IDS.planRun}/artifacts`)).body.artifacts;
    assert.equal(artifacts.length, 2);
    assert.match(artifacts[1].payload.summary, /단위가 달라도 합쳐 주세요/);
    assert.equal((await call(engine, 'POST', `/api/tasks/${IDS.planTask}/revise-plan`, { feedback: '' })).status, 400);

    const approve = await call(engine, 'POST', `/api/tasks/${IDS.planTask}/approve-plan`, { note: '좋아요' });
    assert.deepEqual(approve.body, { approved: true });
    const task = ((await call(engine, 'GET', '/api/tasks')).body.tasks as Task[]).find((t) => t.id === IDS.planTask);
    assert.equal(task?.status, 'pending');
    assert.equal(task?.holdReason, null);
    assert.equal((await call(engine, 'POST', `/api/tasks/${IDS.planTask}/approve-plan`)).status, 409);
    assert.ok(events.some((e) => e.type === 'artifact-created'));
    parseAll(events);
  });

  test('rolling back reverts the later commits, newest first', async () => {
    const { engine } = quietEngine();
    const run = 'run-todo-dark';
    const stages = (await call(engine, 'GET', `/api/runs/${run}/stages`)).body.stages as Array<{
      stage: string;
      commitSha: string | null;
      canRollbackTo: boolean;
    }>;
    assert.deepEqual(
      stages.map((s) => s.canRollbackTo),
      [true, true, true, false, false],
      '마지막 커밋 이후로는 되돌릴 곳이 없어요',
    );

    const bySha = (stage: string) => stages.find((s) => s.stage === stage)?.commitSha;
    const done = await call(engine, 'POST', `/api/runs/${run}/rollback`, { toStage: 'designer' });
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.reverted, [bySha('qa'), bySha('frontend')]);
    assert.match(done.body.head, /^[0-9a-f]{40}$/);

    const after = (await call(engine, 'GET', `/api/runs/${run}/stages`)).body.stages as typeof stages;
    assert.deepEqual(after.map((s) => s.canRollbackTo), [true, false, false, false, false]);

    assert.equal((await call(engine, 'POST', `/api/runs/${run}/rollback`, { toStage: 'qa' })).status, 409);
    assert.equal((await call(engine, 'POST', `/api/runs/${run}/rollback`, { toStage: 'nobody' })).status, 400);
    assert.equal((await call(engine, 'POST', `/api/runs/${RUN}/rollback`, { toStage: 'pm' })).status, 409);
  });

  test('backlog and the assistant', async () => {
    const { engine, events } = quietEngine();
    const queued = await call(engine, 'POST', '/api/backlog/b-1/queue');
    assert.equal(queued.status, 201);
    assert.equal((await call(engine, 'POST', '/api/backlog/b-1/queue')).status, 409);
    assert.equal((await call(engine, 'POST', '/api/backlog/b-2/dismiss')).status, 200);
    const all = await call(engine, 'POST', '/api/backlog/dismiss-all', {});
    assert.deepEqual(all.body, { dismissed: 2 });
    // 더 보기 numbers count what is still open, like the real server (M60).
    const counts = await call(engine, 'GET', '/api/counts');
    assert.equal(counts.body.backlog, 0);
    assert.equal(counts.body.lessons, engine.state.lessons.length);
    parseAll(events);

    const reply = await call(engine, 'POST', '/api/ask', { message: '실패한 일이 왜 멈췄어?', history: [] });
    assert.equal(reply.body.actions[0].kind, 'retry');
    assert.ok(reply.body.text.length > 0);
    const fallback = await call(engine, 'POST', '/api/ask', { message: '안녕' });
    assert.deepEqual(fallback.body.actions, []);
  });

  test('deleting a workspace needs the folder name, and not while it is busy', async () => {
    const { engine } = quietEngine();
    const busy = await call(engine, 'GET', `/api/tasks/${TASK}/delete-info`);
    assert.ok(busy.body.blockedReason);
    assert.equal((await call(engine, 'POST', `/api/tasks/${TASK}/delete-workspace`, { confirm: 'todo-app' })).status, 409);

    const info = await call(engine, 'GET', `/api/tasks/${IDS.paging}/delete-info`);
    assert.equal(info.body.blockedReason, null);
    assert.equal((await call(engine, 'POST', `/api/tasks/${IDS.paging}/delete-workspace`, { confirm: 'wrong' })).status, 400);
    assert.equal((await call(engine, 'POST', `/api/tasks/${IDS.paging}/delete-workspace`, { confirm: 'shop-api' })).status, 200);
    const left = ((await call(engine, 'GET', '/api/tasks')).body.tasks as Task[]).filter((t) => t.workspacePath === '/demo/shop-api');
    assert.equal(left.length, 0);
  });
});

// --- wiring ------------------------------------------------------------------

describe('demo: fetch and WebSocket patches', () => {
  test('only /api on this origin is answered; the rest goes to the real fetch', async () => {
    const { engine } = quietEngine();
    const seen: string[] = [];
    const real = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response('real', { status: 200 });
    }) as typeof fetch;
    const patched = demoFetch(engine, real);

    assert.equal((await patched('/api/tasks')).status, 200);
    assert.equal((await patched(`${BASE.origin}/api/quota`)).status, 200);
    assert.deepEqual(seen, [], 'API 호출이 네트워크로 나가면 안 돼요');

    assert.equal(await (await patched('/assets/logo.png')).text(), 'real');
    assert.equal(await (await patched('https://other.example/api/tasks')).text(), 'real');
    assert.equal(await (await patched('/apiary')).text(), 'real');
    assert.deepEqual(seen, ['/assets/logo.png', 'https://other.example/api/tasks', '/apiary']);
  });

  test('a fetch that was aborted before it started rejects', async () => {
    const { engine } = quietEngine();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(demoFetch(engine)('/api/tasks', { signal: controller.signal }), { name: 'AbortError' });
  });

  test('the fake socket opens, replays engine events as JSON text, and closes cleanly', async () => {
    const engine = createDemoEngine({ now: () => T0, autoLoop: false, emitDelayMs: 0 });
    const Socket = createDemoWebSocket(engine, BASE, undefined);
    const socket = new Socket('ws://demo.test/ws');
    assert.equal(socket.readyState, 0);

    const received: unknown[] = [];
    socket.addEventListener('message', (e) => received.push(JSON.parse(String((e as MessageEvent).data))));
    await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()));
    assert.equal(socket.readyState, 1);

    const event: WsEvent = { type: 'backlog-updated', addedCount: 2, at: new Date(T0).toISOString() };
    engine.emit([event]);
    assert.deepEqual(received, [event]);
    assert.ok(wsEventSchema.safeParse(received[0]).success);

    const closed = new Promise<void>((resolve) => socket.addEventListener('close', () => resolve()));
    socket.close();
    await closed;
    assert.equal(socket.readyState, 3);
    engine.emit([event]);
    assert.equal(received.length, 1, '닫은 뒤에는 더 받지 않아요');
    engine.dispose();
  });

  test('the dashboard\'s own socket address is recognised, including from a file page', () => {
    assert.ok(isDemoSocketUrl('ws://demo.test/ws', BASE));
    assert.ok(isDemoSocketUrl('/ws', BASE));
    assert.ok(isDemoSocketUrl('ws:///ws', new URL('file:///site/index.html')));
    assert.ok(!isDemoSocketUrl('ws://other.test/ws', BASE));
    assert.ok(!isDemoSocketUrl('ws://demo.test/stream', BASE));
    assert.ok(!isDemoSocketUrl('ws://demo.test/wsx', BASE));
  });

  test('a socket to some other address is not faked', () => {
    const engine = createDemoEngine({ autoLoop: false });
    class Real {
      constructor(public url: string) {}
    }
    const Socket = createDemoWebSocket(engine, BASE, Real as unknown as typeof WebSocket);
    const other = new Socket('wss://elsewhere.example/stream') as unknown as Real;
    assert.ok(other instanceof Real);
    assert.throws(() => new (createDemoWebSocket(engine, BASE, undefined))('wss://elsewhere.example/stream'), /WebSocket/);
    engine.dispose();
  });

  test('installDemo swaps fetch and WebSocket, and uninstall puts them back', async () => {
    const realFetch = globalThis.fetch;
    const realSocket = globalThis.WebSocket;
    const demo = await installDemo();
    try {
      assert.notEqual(globalThis.fetch, realFetch);
      const res = await fetch('/api/presets');
      assert.equal(res.status, 200);
      assert.equal((await res.json()).presets.length, 3);

      const socket = new WebSocket('ws://localhost/ws');
      await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()));
      assert.ok(demo.engine.scheduler.pending > 0, '소켓이 열리면 이야기가 시작돼요');
      socket.close();
      await new Promise<void>((resolve) => socket.addEventListener('close', () => resolve()));
      assert.equal(demo.engine.scheduler.pending, 0, '소켓이 닫히면 타이머가 하나도 남지 않아요');
    } finally {
      demo.uninstall();
    }
    assert.equal(globalThis.fetch, realFetch);
    assert.equal(globalThis.WebSocket, realSocket);
  });

  test('the banner says what it is', () => {
    assert.equal(BANNER_TEXT, '데모 — 예시 데이터로 재생 중 · 실제 서버와 연결되지 않아요');
  });
});
