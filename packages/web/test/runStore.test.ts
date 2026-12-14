import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { Run, Task, WsEvent } from '@aiteam/shared';
import { installStorage, json, flush, makeTask, stubFetch } from './helpers';

// The ask log persists to sessionStorage; give it one before the store loads.
installStorage('sessionStorage');
const { cancelPendingRefetches, patchTaskFromEvent, selectTeamState, setRefetchGapMs, useRunStore } = await import(
  '../src/store/runStore'
);
const { useJourneyStore } = await import('../src/store/journeyStore');

const initial = useRunStore.getState();
const store = () => useRunStore.getState();
const apply = (e: WsEvent) => store().applyEvent(e);

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'r1',
    preset: 'feature-dev',
    task: '가계부 앱',
    status: 'running',
    currentStage: null,
    tokenBudget: 1000,
    costBudgetUsd: 1,
    tokensUsed: 0,
    costUsedUsd: 0,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    ...overrides,
  } as Run;
}

const runStarted = (runId: string, extra: Partial<Extract<WsEvent, { type: 'run-started' }>> = {}): WsEvent => ({
  type: 'run-started',
  runId,
  preset: 'feature-dev',
  task: '아주 긴 작업 설명이 여기에 들어가서 스물네 글자를 넘어갑니다',
  tokenBudget: 5000,
  costBudgetUsd: 2,
  createdAt: '2026-12-06T00:00:00.000Z',
  ...extra,
});

const PRESETS = [
  {
    name: 'feature-dev',
    stages: [
      { stage: 'pm', consumes: [], produces: 'spec' },
      { stage: 'backend', consumes: ['spec'], produces: 'code' },
      { stage: 'techlead', consumes: ['code'], produces: 'review' },
    ],
  },
];

beforeEach(() => {
  // Follow-up refetches go out at once here, so a flush() sees every one of them.
  cancelPendingRefetches();
  setRefetchGapMs(0);
  useRunStore.setState(
    {
      ...initial,
      presets: PRESETS as never,
      askLog: [],
      cancelRequested: new Set(),
      blockedTaskIds: new Set(),
    },
    true,
  );
  // Default: every refetch succeeds with nothing in it.
  stubFetch((url) => {
    if (url === '/api/tasks') return json({ tasks: [] });
    if (url.endsWith('/artifacts')) return json({ artifacts: [] });
    if (url === '/api/quota') return json({ sleeping: false, sleepUntil: null, activeRunId: null });
    return undefined;
  });
});

describe('selectTeamState', () => {
  const t = (status: Task['status']) => makeTask({ status });

  test('rate-limit sleep wins over everything', () => {
    const s = selectTeamState({ tasks: [t('running')], quota: { sleeping: true } as never, currentRun: null });
    assert.equal(s.activity, 'sleeping');
    assert.equal(s.label, '쉬는 중');
  });

  test('counts running workspaces and names the count only when there are several', () => {
    const one = selectTeamState({ tasks: [t('running'), t('pending')], quota: null, currentRun: null });
    assert.deepEqual(one, { activity: 'working', label: '일하는 중', pending: 2, runningCount: 1 });
    const two = selectTeamState({ tasks: [t('running'), t('running')], quota: null, currentRun: null });
    assert.equal(two.label, '일하는 중 · 2곳');
  });

  test('a running current run alone means working', () => {
    const s = selectTeamState({ tasks: [], quota: null, currentRun: { status: 'running' } as never });
    assert.equal(s.activity, 'working');
  });

  test('idle distinguishes "about to start" from "nothing to do"', () => {
    assert.equal(selectTeamState({ tasks: [t('paused')], quota: null, currentRun: null }).label, '곧 시작해요');
    const done = selectTeamState({ tasks: [t('completed'), t('failed')], quota: null, currentRun: null });
    assert.deepEqual(done, { activity: 'idle', label: '할 일 없음', pending: 0, runningCount: 0 });
  });
});

describe('applyEvent', () => {
  test('run-started takes over the view with pending stages from the event', () => {
    useRunStore.setState({ viewedRunId: 'old', haltReason: 'x', selectedArtifactId: 'a' });
    apply(runStarted('r1', { stages: ['pm', 'frontend'] }));
    const s = store();
    assert.equal(s.currentRun?.id, 'r1');
    assert.equal(s.currentRun?.status, 'running');
    assert.equal(s.currentRun?.tokensUsed, 0);
    assert.equal(s.viewedRunId, null);
    assert.equal(s.haltReason, null);
    assert.equal(s.selectedArtifactId, null);
    assert.deepEqual(
      s.stages.map((x) => [x.stage, x.status]),
      [['pm', 'pending'], ['frontend', 'pending']],
    );
    // Narrated into the feed, with the task text shortened.
    assert.equal(s.activityLog[0].icon, '🚀');
    assert.match(s.activityLog[0].text, /…"$/);
  });

  test('run-started falls back to the preset stages and restores already-produced hand-offs', async () => {
    stubFetch((url) =>
      url === '/api/runs/r2/artifacts'
        ? json({ artifacts: [{ id: 'a1', producedBy: 'pm', type: 'spec' }] })
        : undefined,
    );
    apply(runStarted('r2'));
    assert.deepEqual(store().stages.map((x) => x.stage), ['pm', 'backend', 'techlead']);
    await flush();
    assert.deepEqual(
      store().stages.map((x) => x.status),
      ['done', 'pending', 'pending'],
    );
    assert.equal(store().artifacts.length, 1);
  });

  test('stage events only touch the run being shown, but keep every run brief current', () => {
    apply(runStarted('r1', { stages: ['pm', 'backend'] }));
    useRunStore.setState({
      runBriefs: {
        other: { prNumber: null, prUrl: null, prMergedAt: null, lastPauseReason: null, currentStage: null },
      },
    });
    apply({ type: 'stage-started', runId: 'other', stage: 'qa', agent: 'qa', status: 'running', startedAt: '' } as WsEvent);
    assert.equal(store().runBriefs.other.currentStage, 'qa');
    assert.deepEqual(store().stages.map((x) => x.status), ['pending', 'pending']);

    apply({ type: 'stage-started', runId: 'r1', stage: 'pm', agent: 'pm', status: 'running', startedAt: '' } as WsEvent);
    apply({ type: 'stage-completed', runId: 'r1', stage: 'pm', agent: 'pm', status: 'completed', completedAt: '' } as WsEvent);
    apply({ type: 'stage-started', runId: 'r1', stage: 'backend', agent: 'backend', status: 'running', startedAt: '' } as WsEvent);
    apply({ type: 'stage-completed', runId: 'r1', stage: 'backend', agent: 'backend', status: 'failed', completedAt: '' } as WsEvent);
    // An unplanned stage is appended rather than dropped.
    apply({ type: 'stage-started', runId: 'r1', stage: 'devops', agent: 'devops', status: 'running', startedAt: '' } as WsEvent);
    assert.deepEqual(
      store().stages.map((x) => [x.stage, x.status]),
      [['pm', 'done'], ['backend', 'failed'], ['devops', 'running']],
    );
    // Stage-start narration uses the Korean role with the right particle.
    assert.ok(store().activityLog.some((e) => e.text === '환경 담당이 일을 시작했어요'));
    assert.ok(store().activityLog.some((e) => e.text === '서버 담당이 하던 일을 멈췄어요'));
  });

  test('budget and completion updates apply to the current run only', () => {
    apply(runStarted('r1'));
    apply({ type: 'budget-updated', runId: 'zzz', tokensUsed: 9, tokenBudget: 9, costUsedUsd: 9, costBudgetUsd: 9 } as WsEvent);
    assert.equal(store().currentRun?.tokensUsed, 0);
    apply({ type: 'budget-updated', runId: 'r1', tokensUsed: 120, tokenBudget: 5000, costUsedUsd: 0.5, costBudgetUsd: 2 } as WsEvent);
    assert.equal(store().currentRun?.tokensUsed, 120);
    assert.equal(store().currentRun?.costUsedUsd, 0.5);
    apply({ type: 'run-completed', runId: 'r1', status: 'completed', completedAt: '2026-12-06T09:00:00.000Z' } as WsEvent);
    assert.equal(store().currentRun?.status, 'completed');
    assert.equal(store().currentRun?.updatedAt, '2026-12-06T09:00:00.000Z');
  });

  test('a halt with a reset time is a pause, without one it is a hard stop', () => {
    apply(runStarted('r1'));
    apply({ type: 'run-halted', runId: 'r1', reason: 'rate limit', haltedAt: '', resetsAt: 123 } as WsEvent);
    assert.equal(store().currentRun?.status, 'paused');
    assert.equal(store().haltReason, 'rate limit');
    apply({ type: 'run-halted', runId: 'r1', reason: 'budget', haltedAt: '' } as WsEvent);
    assert.equal(store().currentRun?.status, 'halted');
  });

  test('a cancel request is shown until any real status for that task arrives', async () => {
    apply({ type: 'task-cancel-requested', taskId: 't-a' } as WsEvent);
    apply({ type: 'task-cancel-requested', taskId: 't-b' } as WsEvent);
    assert.deepEqual([...store().cancelRequested].sort(), ['t-a', 't-b']);
    apply({ type: 'task-updated', taskId: 't-a', status: 'running', updatedAt: '' } as WsEvent);
    assert.deepEqual([...store().cancelRequested], ['t-b']);
    await flush();
  });

  test('a resume refetches the list, so a task approved or rested back to work stops reading "쉬는 중"', async () => {
    let status = 'paused';
    const calls = stubFetch((url) =>
      url === '/api/tasks' ? json({ tasks: [makeTask({ id: 'r1', status: status as 'paused' })], blockedTaskIds: [], runs: {} }) : json({}),
    );
    await store().loadTasks();
    assert.equal(store().tasks[0].status, 'paused');
    status = 'running';
    apply({ type: 'resumed', taskId: 'r1', runId: 'run-1', resumedAt: '' } as WsEvent);
    await flush();
    assert.equal(store().tasks[0].status, 'running');
    assert.ok(calls.filter((c) => c.url === '/api/tasks').length >= 2);
  });

  test('task events refetch the list, keeping the old array when nothing visible changed', async () => {
    const rows = [makeTask({ id: 'k1', status: 'running' }), makeTask({ id: 'k2' })];
    const same = rows.map((r) => ({ ...r, prompt: 'prompt edits are not compared' }));
    let reply: unknown = { tasks: rows, blockedTaskIds: ['k2'], runs: {} };
    const calls = stubFetch((url) => (url === '/api/tasks' ? json(reply) : undefined));

    apply({ type: 'task-queued', taskId: 'k2', title: '', status: 'pending', createdAt: '' } as WsEvent);
    await flush();
    const first = store().tasks;
    assert.deepEqual(first.map((t) => t.id), ['k1', 'k2']);
    assert.ok(store().blockedTaskIds.has('k2'));

    reply = { tasks: same, blockedTaskIds: ['k2'], runs: {} };
    apply({ type: 'task-updated', taskId: 'k1', status: 'running', updatedAt: '' } as WsEvent);
    await flush();
    assert.equal(store().tasks, first, 'unchanged list keeps its identity');

    reply = { tasks: same, blockedTaskIds: [], runs: {} };
    await store().loadTasks();
    assert.notEqual(store().tasks, first, 'a change in the blocked set replaces the list');
    assert.equal(store().blockedTaskIds.size, 0);

    // A merge changes only the run brief, which must still come through.
    const before = store().tasks;
    reply = {
      tasks: same,
      blockedTaskIds: [],
      runs: { r: { prNumber: 1, prUrl: null, prMergedAt: 'now', lastPauseReason: null, currentStage: null } },
    };
    await store().loadTasks();
    assert.equal(store().runBriefs.r.prMergedAt, 'now');
    assert.notEqual(store().tasks, before);
    assert.equal(calls.filter((c) => c.url === '/api/tasks').length, 4);
  });

  test('a failed or needs-review task makes the assistant speak up; a cancel does not', async () => {
    useRunStore.setState({ tasks: [makeTask({ id: 'f1', title: '가계부' }), makeTask({ id: 'f2', prompt: '로그인 화면 만들기' })] });
    apply({ type: 'task-completed', taskId: 'f1', runId: null, status: 'failed', completedAt: '' } as WsEvent);
    apply({ type: 'task-completed', taskId: 'f2', runId: null, status: 'needs-review', completedAt: '' } as WsEvent);
    apply({ type: 'task-completed', taskId: 'f1', runId: null, status: 'cancelled', completedAt: '' } as WsEvent);
    const said = store().askLog.map((e) => [e.role, e.text]);
    assert.deepEqual(said, [
      ['assistant', '「가계부」가 멈췄어요. 왜 그런지 물어보시면 기록을 보고 알려드릴게요.'],
      ['assistant', '「로그인 화면 만들기」는 다 만들었는데 확인할 게 남았어요. 무엇이 걸렸는지 물어보세요.'],
    ]);
    await flush();
  });

  test('the activity feed does not call a 봐주세요 run done (M62)', async () => {
    useRunStore.setState({ activityLog: [] });
    apply({ type: 'run-completed', runId: 'r1', status: 'completed', completedAt: '' } as WsEvent);
    apply({ type: 'task-completed', taskId: 'f1', runId: 'r1', status: 'needs-review', completedAt: '' } as WsEvent);
    assert.deepEqual(
      store().activityLog.map((e) => e.text),
      ['다 만들었는데 확인할 게 남았어요', '팀이 작업을 마쳤어요'],
    );
    await flush();
  });

  test('the done notification says when tests did not prove it (M62)', async () => {
    const shown: string[] = [];
    class FakeNotification {
      static permission = 'granted';
      constructor(_title: string, options: { body: string }) {
        shown.push(options.body);
      }
    }
    const globals = globalThis as Record<string, unknown>;
    globals.window = { Notification: FakeNotification };
    globals.Notification = FakeNotification;
    globals.document = { visibilityState: 'hidden' };
    try {
      stubFetch((url) => {
        if (url === '/api/tasks') return json({ tasks: [] });
        if (url === '/api/runs/unproven/verification') return json({ verification: { level: 'unverified' } });
        if (url === '/api/runs/proven/verification') return json({ verification: { level: 'verified' } });
        return undefined;
      });
      for (const runId of ['unproven', 'proven', 'unreadable']) {
        apply({ type: 'task-completed', taskId: 'x', runId, status: 'completed', completedAt: '' } as WsEvent);
        await flush();
      }
      assert.deepEqual(shown, ['일을 다 끝냈어요 (테스트로는 확인 못 했어요)', '일을 다 끝냈어요', '일을 다 끝냈어요']);
    } finally {
      delete globals.window;
      delete globals.Notification;
      delete globals.document;
    }
  });

  test('study and backlog events bump their ticks', () => {
    apply({ type: 'studied', role: 'qa', noteCount: 3 } as WsEvent);
    apply({ type: 'backlog-updated', addedCount: 2 } as WsEvent);
    assert.equal(store().studyTick, 1);
    assert.equal(store().backlogTick, 1);
    // Only the health check speaks up on its own (M60: the idea scout is gone).
    assert.equal(store().askLog.length, 0);
    assert.ok(store().activityLog.some((e) => e.text === '테스트 담당이 요즘 흐름을 3건 정리했어요'));
  });

  test('health-check backlog events: a broken folder gets a line, a closed suggestion only refreshes (M59)', () => {
    apply({ type: 'backlog-updated', addedCount: 1, source: 'health' } as WsEvent);
    assert.equal(store().backlogTick, 1);
    assert.match(store().askLog.at(-1)!.text, /건강검진/);
    const said = store().askLog.length;
    apply({ type: 'backlog-updated', addedCount: 0, source: 'health' } as WsEvent);
    assert.equal(store().backlogTick, 2, '닫힌 제안도 목록은 다시 불러와요');
    assert.equal(store().askLog.length, said);
  });

  test('the activity feed is newest-first and capped at 60 lines', () => {
    for (let i = 0; i < 65; i++) apply({ type: 'task-queued', taskId: `q${i}`, title: '', status: 'pending', createdAt: '' } as WsEvent);
    apply({ type: 'resumed' } as WsEvent);
    const log = store().activityLog;
    assert.equal(log.length, 60);
    assert.equal(log[0].text, '하던 곳부터 이어서 해요');
  });

  test('auth-error records the message straight away', async () => {
    apply({ type: 'auth-error', message: '토큰이 만료됐어요' } as WsEvent);
    assert.equal(store().authErrorMessage, '토큰이 만료됐어요');
    await flush();
  });
});

describe('task events, a burst at a time (M60)', () => {
  const listReply = (tasks: Task[]) => json({ tasks, blockedTaskIds: [], runs: {} });

  test('the row shows what the event says before any refetch lands', async () => {
    useRunStore.setState({ tasks: [makeTask({ id: 'p1', status: 'pending' }), makeTask({ id: 'p2' })] });
    const held: Array<() => void> = [];
    // The list request does not answer until the end of the test.
    stubFetch(() => new Promise<Response>((r) => held.push(() => r(json({}, 500)))));
    apply({ type: 'task-started', taskId: 'p1', runId: 'run-9', startedAt: '2026-12-07T01:00:00.000Z' } as WsEvent);
    assert.equal(store().tasks[0].status, 'running');
    assert.equal(store().tasks[0].runId, 'run-9');
    apply({ type: 'task-completed', taskId: 'p1', runId: 'run-9', status: 'needs-review', completedAt: '2026-12-07T02:00:00.000Z' } as WsEvent);
    assert.equal(store().tasks[0].status, 'needs-review');
    assert.equal(store().tasks[0].updatedAt, '2026-12-07T02:00:00.000Z');
    apply({ type: 'task-updated', taskId: 'p2', status: 'cancelled', updatedAt: '' } as WsEvent);
    assert.equal(store().tasks[1].status, 'cancelled');
    assert.equal(store().tasks[1].updatedAt, '2026-12-01T00:00:00.000Z', 'an empty time keeps the old one');
    while (held.length > 0) {
      held.shift()!();
      await flush();
    }
  });

  test('patching leaves the list alone when the row is unknown or already says so', () => {
    const tasks = [makeTask({ id: 'same', status: 'running' })];
    assert.equal(patchTaskFromEvent(tasks, { type: 'task-updated', taskId: 'other', status: 'failed', updatedAt: 'x' } as WsEvent), tasks);
    assert.equal(patchTaskFromEvent(tasks, { type: 'task-updated', taskId: 'same', status: 'running', updatedAt: '' } as WsEvent), tasks);
    assert.equal(patchTaskFromEvent(tasks, { type: 'studied', role: 'qa', noteCount: 1 } as WsEvent), tasks);
  });

  test('a burst of task events sends one list request now, not one per event', async () => {
    let release: () => void = () => {};
    const rows = [makeTask({ id: 'b1', status: 'running' })];
    const calls = stubFetch((url) =>
      url === '/api/tasks' ? new Promise<Response>((r) => (release = () => r(listReply(rows)))) : undefined,
    );
    for (let i = 0; i < 6; i++) {
      // Nothing fetched lately: the first goes out at once; the rest fall inside the gap.
      if (i === 1) setRefetchGapMs(60_000);
      apply({ type: 'task-updated', taskId: 'b1', status: 'running', updatedAt: `2026-12-07T00:00:0${i}.000Z` } as WsEvent);
    }
    const lists = () => calls.filter((c) => c.url === '/api/tasks').length;
    assert.equal(lists(), 1, 'the first event fetches at once');
    release();
    await flush();
    // The other five folded into one follow-up that waits out the gap (timing: see coalesce.test.ts).
    assert.equal(lists(), 1);
    cancelPendingRefetches();
  });

  test('a fetch already overtaken by newer events does not overwrite them; the one after does', async () => {
    const answers: Array<(r: Response) => void> = [];
    stubFetch((url) => (url === '/api/tasks' ? new Promise<Response>((r) => answers.push(r)) : undefined));
    useRunStore.setState({ tasks: [makeTask({ id: 'o1', status: 'pending' })] });
    apply({ type: 'task-started', taskId: 'o1', runId: 'r', startedAt: '' } as WsEvent);
    apply({ type: 'task-completed', taskId: 'o1', runId: 'r', status: 'completed', completedAt: '' } as WsEvent);
    assert.equal(store().tasks[0].status, 'completed');
    // The first answer was taken before the finish: it must not put "running" back.
    answers[0](listReply([makeTask({ id: 'o1', status: 'running', runId: 'r' })]));
    await flush();
    assert.equal(store().tasks[0].status, 'completed');
    assert.equal(answers.length, 2, 'one follow-up for the event that came in meanwhile');
    answers[1](listReply([makeTask({ id: 'o1', status: 'completed', runId: 'r' })]));
    await flush();
    assert.equal(store().tasks[0].status, 'completed');
  });

  test('only a queued or finished task moves the side lists; a start or an edit does not', () => {
    stubFetch((url) => (url === '/api/tasks' ? listReply([]) : undefined));
    apply({ type: 'task-started', taskId: 'x', runId: 'r', startedAt: '' } as WsEvent);
    apply({ type: 'task-updated', taskId: 'x', status: 'running', updatedAt: '' } as WsEvent);
    assert.equal(store().queuedTick, 0);
    assert.equal(store().finishedTick, 0);
    apply({ type: 'task-queued', taskId: 'y', title: '', status: 'pending', createdAt: '' } as WsEvent);
    apply({ type: 'task-completed', taskId: 'x', runId: 'r', status: 'completed', completedAt: '' } as WsEvent);
    assert.equal(store().queuedTick, 1);
    assert.equal(store().finishedTick, 1);
  });

  test('a usage reading alone refreshes the quota, not the list or the open task', async () => {
    const quota = { sleeping: false, sleepUntil: null, activeRunId: null, usageGate: null };
    const calls = stubFetch((url) => {
      if (url === '/api/quota') return json(quota);
      if (url === '/api/tasks') return listReply([]);
      return undefined;
    });
    useRunStore.setState({ quota: quota as never });
    const tick = useJourneyStore.getState().refreshTick;
    apply({ type: 'quota-updated', windowTokensUsed: 10, windowResetAt: null, sleeping: false, usageGate: null } as WsEvent);
    await flush();
    assert.equal(calls.filter((c) => c.url === '/api/tasks').length, 0);
    assert.equal(calls.filter((c) => c.url === '/api/quota').length, 1);
    assert.equal(useJourneyStore.getState().refreshTick, tick);

    // Falling asleep (or a usage hold starting) can move task status: then the list too.
    apply({ type: 'quota-updated', windowTokensUsed: 10, windowResetAt: null, sleeping: true } as WsEvent);
    await flush();
    assert.equal(calls.filter((c) => c.url === '/api/tasks').length, 1);
    assert.ok(useJourneyStore.getState().refreshTick > tick);
    useRunStore.setState({ quota: quota as never });
    apply({
      type: 'quota-updated',
      windowTokensUsed: 10,
      windowResetAt: null,
      sleeping: false,
      usageGate: { kind: 'yield', until: '2026-12-07T09:00:00.000Z' },
    } as WsEvent);
    await flush();
    assert.equal(calls.filter((c) => c.url === '/api/tasks').length, 2);
  });
});

describe('after a socket reconnect (M60)', () => {
  test('reads the list, quota and questions again, and follows a run that started unseen', async () => {
    const calls = stubFetch((url) => {
      if (url === '/api/tasks') return json({ tasks: [makeTask({ id: 'rs', status: 'running', runId: 'new-run' })], blockedTaskIds: [], runs: {} });
      if (url === '/api/quota') return json({ sleeping: false, sleepUntil: null, activeRunId: null });
      if (url === '/api/questions') return json({ questions: [] });
      if (url === '/api/runs/new-run') return json(makeRun({ id: 'new-run', currentStage: 'pm' }));
      if (url === '/api/runs/new-run/artifacts') return json({ artifacts: [] });
      return undefined;
    });
    apply(runStarted('old-run'));
    await flush();
    const tick = useJourneyStore.getState().refreshTick;
    await store().resync();
    await flush();
    assert.equal(store().resyncTick, 1);
    assert.equal(store().tasks[0].status, 'running');
    assert.equal(store().currentRun?.id, 'new-run');
    assert.deepEqual(store().stages.map((x) => [x.stage, x.status]), [['pm', 'running'], ['backend', 'pending'], ['techlead', 'pending']]);
    assert.ok(useJourneyStore.getState().refreshTick > tick, 'an open task reads its record again');
    for (const url of ['/api/tasks', '/api/quota', '/api/questions']) {
      assert.ok(calls.some((c) => c.url === url), url);
    }
  });

  test('a run the owner opened by hand stays the one shown', async () => {
    stubFetch((url) => {
      if (url === '/api/tasks') return json({ tasks: [makeTask({ id: 'rs', status: 'running', runId: 'live' })], blockedTaskIds: [], runs: {} });
      if (url === '/api/runs/picked') return json(makeRun({ id: 'picked', status: 'completed' }));
      if (url === '/api/runs/picked/artifacts') return json({ artifacts: [] });
      if (url === '/api/quota') return json({ sleeping: false });
      return undefined;
    });
    await store().viewRun('picked');
    await store().resync();
    assert.equal(store().currentRun?.id, 'picked');
    assert.equal(store().viewedRunId, 'picked');
  });
});

describe('hydrate', () => {
  test('restores the running task’s run and derives stage status from its artifacts', async () => {
    const tasks = [
      makeTask({ id: 'h1', status: 'completed', runId: 'old', updatedAt: '2026-12-06T05:00:00.000Z' }),
      makeTask({ id: 'h2', status: 'running', runId: 'live', updatedAt: '2026-12-01T00:00:00.000Z' }),
    ];
    stubFetch((url) => {
      if (url === '/api/presets') return json({ presets: PRESETS });
      if (url === '/api/tasks') return json({ tasks, blockedTaskIds: ['h1'], runs: {} });
      if (url === '/api/quota') return json({ sleeping: false, sleepUntil: null, activeRunId: null, authHalt: { message: 'm', at: '' } });
      if (url === '/api/runs/live') return json(makeRun({ id: 'live', currentStage: 'backend' }));
      if (url === '/api/runs/live/artifacts') return json({ artifacts: [{ id: 'a', type: 'spec', producedBy: 'pm' }] });
      return undefined;
    });
    useRunStore.setState({ hydrated: false });
    await store().hydrate();
    const s = store();
    assert.equal(s.hydrated, true);
    assert.equal(s.authErrorMessage, 'm');
    assert.ok(s.blockedTaskIds.has('h1'));
    assert.equal(s.currentRun?.id, 'live');
    assert.deepEqual(
      s.stages.map((x) => [x.stage, x.status]),
      [['pm', 'done'], ['backend', 'running'], ['techlead', 'pending']],
    );
    assert.equal(s.activityLog[0].text, '서버 담당이 일하는 중이에요');
  });

  test('an auto run shows the stages the server planned for it, not a re-plan of its text (M59)', async () => {
    const calls = stubFetch((url) => {
      if (url === '/api/runs/auto1') return json(makeRun({ id: 'auto1', preset: 'auto', task: '긴 맥락 '.repeat(200) }));
      if (url === '/api/runs/auto1/artifacts') return json({ artifacts: [] });
      if (url === '/api/runs/auto1/stages') return json({ stages: [{ stage: 'frontend', status: 'pending' }] });
      return undefined;
    });
    await store().viewRun('auto1');
    assert.deepEqual(store().stages.map((x) => x.stage), ['frontend']);
    assert.ok(!calls.some((c) => c.method === 'POST'), '미리보기를 다시 계산하지 않는다');
  });

  test('still marks the store hydrated when the server is down', async () => {
    stubFetch(() => json({}, 500));
    useRunStore.setState({ hydrated: false });
    await assert.rejects(store().hydrate());
    assert.equal(store().hydrated, true);
  });
});
