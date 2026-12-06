import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ActivityEntry } from '@aiteam/shared';
import type { RunBrief } from '../src/api/client';
import { ROSTER } from '../src/agents';
import {
  activityText,
  buildStaffView,
  CARD_CAP,
  sleepNote,
  staleFeedRuns,
  taskLabel,
  wakeLabel,
  type StaffInput,
} from '../src/components/shell/side/staffModel';
import { useStaffFeed } from '../src/store/staffFeedStore';
import { installStorage, makeTask } from './helpers';

// The unread rule reads the ask log, which persists to sessionStorage.
installStorage('sessionStorage');
const { countReplies } = await import('../src/components/shell/side/assistantUnread');

const NOW = new Date(2026, 11, 6, 21, 0, 0).getTime();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

const entry = (over: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: 1,
  runId: 'r1',
  stage: 'backend',
  role: 'backend',
  kind: 'edit',
  target: 'src/orders.ts',
  at: ago(0),
  ...over,
});

const input = (over: Partial<StaffInput> = {}): StaffInput => ({
  tasks: [],
  runBriefs: {},
  latestByRun: {},
  quota: null,
  now: NOW,
  ...over,
});

describe('who is on a task', () => {
  test('nothing running: no cards, everybody is resting', () => {
    const view = buildStaffView(input());
    assert.deepEqual(view.cards, []);
    assert.equal(view.hidden, 0);
    assert.equal(view.idle.length, ROSTER.length);
    assert.deepEqual(
      view.idle.map((m) => m.name),
      ROSTER.map((p) => p.role),
    );
    assert.equal(view.sleepNote, null);
  });

  test('a running task puts the stage owner on a card, with the minutes and the newest file', () => {
    const task = makeTask({ id: 'a', title: '주문 내보내기', status: 'running', runId: 'r1', updatedAt: ago(12) });
    const view = buildStaffView(
      input({
        tasks: [task],
        runBriefs: { r1: brief({ currentStage: 'backend' }) },
        latestByRun: { r1: entry() },
      }),
    );
    assert.equal(view.cards.length, 1);
    const [card] = view.cards;
    assert.equal(card.role, 'backend');
    assert.equal(card.name, '서버 담당');
    assert.equal(card.initial, '서');
    assert.equal(card.state, 'working');
    assert.equal(card.status, '일하는 중 · 12분째');
    assert.equal(card.taskId, 'a');
    assert.equal(card.title, '주문 내보내기');
    assert.equal(card.line, '고쳤어요 · src/orders.ts');
    // Whoever has a card is not listed as resting.
    assert.ok(!view.idle.some((m) => m.role === 'backend'));
    assert.equal(view.idle.length, ROSTER.length - 1);
  });

  test('the minutes read as "방금 시작" under a minute and as hours past one', () => {
    const at = (updatedAt: string) =>
      buildStaffView(
        input({
          tasks: [makeTask({ status: 'running', runId: 'r1', updatedAt })],
          runBriefs: { r1: brief({ currentStage: 'pm' }) },
        }),
      ).cards[0].status;
    assert.equal(at(ago(0)), '일하는 중 · 방금 시작');
    assert.equal(at(ago(135)), '일하는 중 · 2시간째');
    assert.equal(at('not a date'), '일하는 중');
  });

  test('with no activity yet the line says what this teammate does', () => {
    const view = buildStaffView(
      input({
        tasks: [makeTask({ status: 'running', runId: 'r1' })],
        runBriefs: { r1: brief({ currentStage: 'qa' }) },
      }),
    );
    assert.equal(view.cards[0].line, '진짜 잘 되는지 하나씩 눌러봐요');
  });

  test("the previous teammate's last file is not shown under the next one", () => {
    const view = buildStaffView(
      input({
        tasks: [makeTask({ status: 'running', runId: 'r1' })],
        runBriefs: { r1: brief({ currentStage: 'qa' }) },
        latestByRun: { r1: entry({ role: 'backend', stage: 'backend' }) },
      }),
    );
    assert.equal(view.cards[0].line, '진짜 잘 되는지 하나씩 눌러봐요');
  });

  test('no stage yet: the newest activity names who is acting, and with neither there is no card', () => {
    const task = makeTask({ status: 'running', runId: 'r1' });
    const named = buildStaffView(input({ tasks: [task], latestByRun: { r1: entry({ role: 'pm', stage: 'pm' }) } }));
    assert.equal(named.cards[0].role, 'pm');
    assert.equal(buildStaffView(input({ tasks: [task] })).cards.length, 0);
  });

  test('two tasks on the same teammate are two cards', () => {
    const view = buildStaffView(
      input({
        tasks: [
          makeTask({ id: 'a', status: 'running', runId: 'r1' }),
          makeTask({ id: 'b', status: 'running', runId: 'r2' }),
        ],
        runBriefs: { r1: brief({ currentStage: 'backend' }), r2: brief({ currentStage: 'backend' }) },
      }),
    );
    assert.deepEqual(view.cards.map((c) => c.taskId), ['a', 'b']);
    assert.equal(new Set(view.cards.map((c) => c.key)).size, 2);
  });
});

describe('who is waiting on the owner', () => {
  test('a plan waiting for approval is the planner; a review waiting is the lead', () => {
    const view = buildStaffView(
      input({
        tasks: [
          makeTask({ id: 'plan', status: 'paused', holdReason: 'plan-approval' }),
          makeTask({ id: 'review', status: 'needs-review' }),
        ],
      }),
    );
    const byTask = Object.fromEntries(view.cards.map((c) => [c.taskId, c]));
    assert.equal(byTask.plan.role, 'pm');
    assert.equal(byTask.plan.status, '내 확인을 기다림');
    assert.equal(byTask.plan.state, 'waiting');
    assert.equal(byTask.review.role, 'techlead');
    assert.equal(byTask.review.status, '내 확인을 기다림');
  });

  test('a task resting for the usage limit, a failed one and a queued one have no card', () => {
    const view = buildStaffView(
      input({
        tasks: [
          makeTask({ status: 'paused' }),
          makeTask({ status: 'failed' }),
          makeTask({ status: 'pending' }),
          makeTask({ status: 'cancelled' }),
        ],
      }),
    );
    assert.deepEqual(view.cards, []);
  });
});

describe('who just finished', () => {
  test('a task completed minutes ago shows the last teammate, as 방금 끝냄', () => {
    const task = makeTask({ id: 'd', status: 'completed', runId: 'r1', updatedAt: ago(3) });
    const named = buildStaffView(input({ tasks: [task], latestByRun: { r1: entry({ role: 'security' }) } }));
    assert.equal(named.cards[0].role, 'security');
    assert.equal(named.cards[0].status, '방금 끝냄');
    assert.equal(named.cards[0].state, 'done');
    assert.equal(named.cards[0].line, null);
    // Without a record of the last move, the lead — every pipeline ends with them.
    assert.equal(buildStaffView(input({ tasks: [task] })).cards[0].role, 'techlead');
  });

  test('ten minutes is the edge', () => {
    const at = (m: number) =>
      buildStaffView(input({ tasks: [makeTask({ status: 'completed', updatedAt: ago(m) })] })).cards.length;
    assert.equal(at(10), 1);
    assert.equal(at(11), 0);
  });
});

describe('the card list', () => {
  test('working first, then waiting on the owner, then just finished', () => {
    const view = buildStaffView(
      input({
        tasks: [
          makeTask({ id: 'done', status: 'completed', updatedAt: ago(2) }),
          makeTask({ id: 'wait', status: 'needs-review', updatedAt: ago(30) }),
          makeTask({ id: 'work', status: 'running', runId: 'r1' }),
        ],
        runBriefs: { r1: brief({ currentStage: 'pm' }) },
      }),
    );
    assert.deepEqual(view.cards.map((c) => c.taskId), ['work', 'wait', 'done']);
  });

  test('more than the cap: the first cards stay and the rest are counted', () => {
    const tasks = Array.from({ length: CARD_CAP + 3 }, (_, i) =>
      makeTask({ id: `t${i}`, status: 'running', runId: `r${i}` }),
    );
    const runBriefs = Object.fromEntries(tasks.map((t) => [t.runId!, brief({ currentStage: 'backend' })]));
    const view = buildStaffView(input({ tasks, runBriefs }));
    assert.equal(view.cards.length, CARD_CAP);
    assert.equal(view.hidden, 3);
    assert.deepEqual(view.cards.map((c) => c.taskId), tasks.slice(0, CARD_CAP).map((t) => t.id));
  });

  test('a hidden card still counts its teammate as busy', () => {
    const tasks = [
      makeTask({ status: 'running', runId: 'r1' }),
      makeTask({ status: 'running', runId: 'r2' }),
    ];
    const runBriefs = { r1: brief({ currentStage: 'pm' }), r2: brief({ currentStage: 'devops' }) };
    const view = buildStaffView(input({ tasks, runBriefs }), 1);
    assert.equal(view.cards.length, 1);
    assert.equal(view.hidden, 1);
    assert.ok(!view.idle.some((m) => m.role === 'devops'));
  });
});

describe('the task name on a card', () => {
  test('the title, else the start of the request, on one line', () => {
    assert.equal(taskLabel({ title: '주문 내보내기', prompt: 'x' }), '주문 내보내기');
    assert.equal(taskLabel({ title: '', prompt: '주문\n\n  내보내기\t만들어줘' }), '주문 내보내기 만들어줘');
  });

  test('a long request is cut with an ellipsis, not left to push the column', () => {
    const label = taskLabel({ title: '', prompt: '가'.repeat(300) });
    assert.equal(label.length, 80);
    assert.ok(label.endsWith('…'));
  });
});

describe('the activity line', () => {
  test('reads like the 실시간 기록 legend: what was done, then what to', () => {
    assert.equal(activityText({ kind: 'edit', target: 'src/orders.ts' }), '고쳤어요 · src/orders.ts');
    assert.equal(activityText({ kind: 'run', target: 'pnpm  test\n--watch' }), '실행했어요 · pnpm test --watch');
    assert.equal(activityText({ kind: 'read', target: '' }), '읽었어요');
  });

  test('a kind the server adds later still shows', () => {
    assert.equal(activityText({ kind: 'deploy' as ActivityEntry['kind'], target: 'x' }), 'deploy · x');
  });
});

describe('the usage-limit note', () => {
  const at = (h: number, m = 0, dayOffset = 0) => new Date(2026, 11, 6 + dayOffset, h, m).toISOString();

  test('nothing when nobody is out of usage', () => {
    assert.equal(sleepNote(null, NOW), null);
    assert.equal(sleepNote({ sleeping: false, sleepUntil: null }, NOW), null);
    assert.equal(sleepNote({ sleeping: false, sleepUntil: null, codex: { sleeping: false, sleepUntil: null, windowTokensUsed: 0 } }, NOW), null);
  });

  test('says when work starts again', () => {
    assert.equal(sleepNote({ sleeping: true, sleepUntil: at(21, 40) }, NOW), '사용량을 다 써서 21:40에 다시 일해요');
  });

  test('another day says so', () => {
    assert.equal(sleepNote({ sleeping: true, sleepUntil: at(2, 10, 1) }, NOW), '사용량을 다 써서 내일 02:10에 다시 일해요');
    assert.equal(sleepNote({ sleeping: true, sleepUntil: at(2, 10, 3) }, NOW), '사용량을 다 써서 12월 9일 02:10에 다시 일해요');
  });

  test('no time known, or the time already passed, still says something true', () => {
    assert.equal(sleepNote({ sleeping: true, sleepUntil: null }, NOW), '사용량을 다 써서 쉬는 중이에요. 풀리면 다시 일해요');
    assert.equal(sleepNote({ sleeping: true, sleepUntil: at(20, 50) }, NOW), '사용량을 다 써서 쉬는 중이에요. 곧 다시 일해요');
  });

  test('when only one of two agents is out, it is named; when both are, the earlier wake-up counts', () => {
    const codex = (sleeping: boolean, sleepUntil: string | null) => ({ sleeping, sleepUntil, windowTokensUsed: 0 });
    assert.equal(
      sleepNote({ sleeping: false, sleepUntil: null, codex: codex(true, at(22, 5)) }, NOW),
      'Codex 사용량을 다 써서 22:05에 다시 일해요',
    );
    assert.equal(
      sleepNote({ sleeping: true, sleepUntil: at(23, 0), codex: codex(false, null) }, NOW),
      'Claude 사용량을 다 써서 23:00에 다시 일해요',
    );
    assert.equal(
      sleepNote({ sleeping: true, sleepUntil: at(23, 0), codex: codex(true, at(22, 5)) }, NOW),
      '사용량을 다 써서 22:05에 다시 일해요',
    );
  });

  test('is part of the view', () => {
    const view = buildStaffView(input({ quota: { sleeping: true, sleepUntil: at(21, 40) } }));
    assert.equal(view.sleepNote, '사용량을 다 써서 21:40에 다시 일해요');
    assert.equal(wakeLabel(at(21, 40), NOW), '21:40');
  });
});

describe('letting go of old activity lines', () => {
  const latest = { r1: entry(), r2: entry({ runId: 'r2' }), r3: entry({ runId: 'r3' }), r4: entry({ runId: 'r4' }) };

  test('drops runs whose task is known and not running; keeps running, fresh-done and unknown ones', () => {
    const tasks = [
      makeTask({ status: 'running', runId: 'r1' }),
      makeTask({ status: 'completed', runId: 'r2', updatedAt: ago(2) }),
      makeTask({ status: 'completed', runId: 'r3', updatedAt: ago(60) }),
    ];
    // r4 has no task in the list yet — the list may just not have caught up.
    assert.deepEqual(staleFeedRuns(tasks, latest, NOW), ['r3']);
  });

  test('a failed, cancelled or waiting task has nothing to show either', () => {
    const tasks = [
      makeTask({ status: 'failed', runId: 'r1' }),
      makeTask({ status: 'cancelled', runId: 'r2' }),
      makeTask({ status: 'paused', runId: 'r3' }),
    ];
    assert.deepEqual(staleFeedRuns(tasks, latest, NOW).sort(), ['r1', 'r2', 'r3']);
  });
});

describe('the staff feed store', () => {
  test('forgetMany drops several runs in one update and ignores unknown ones', () => {
    const store = useStaffFeed;
    store.setState({ latestByRun: {} });
    store.getState().push(entry({ id: 1, runId: 'a' }));
    store.getState().push(entry({ id: 2, runId: 'b' }));
    store.getState().push(entry({ id: 3, runId: 'c' }));
    let updates = 0;
    const unsubscribe = store.subscribe(() => (updates += 1));
    store.getState().forgetMany(['a', 'c', 'zzz']);
    store.getState().forgetMany(['zzz']);
    unsubscribe();
    assert.deepEqual(Object.keys(store.getState().latestByRun), ['b']);
    assert.equal(updates, 1);
  });

  test('the server’s own test run does not take a teammate’s place on the card', () => {
    const store = useStaffFeed;
    store.setState({ latestByRun: {} });
    store.getState().push(entry({ id: 1, runId: 'solo', role: 'backend', stage: 'backend' }));
    store.getState().push(entry({ id: 2, runId: 'solo', role: 'qa', stage: 'test-gate' }));
    assert.equal(store.getState().latestByRun.solo.role, 'backend');
  });
});

describe('what counts as the assistant having said something', () => {
  test('only finished assistant turns — not the owner, not the "생각하는 중…" placeholder', () => {
    assert.equal(
      countReplies([
        { role: 'you' },
        { role: 'assistant', pending: true },
        { role: 'assistant' },
        { role: 'assistant', pending: false },
      ]),
      2,
    );
    assert.equal(countReplies([]), 0);
  });

  test('the placeholder turning into its answer adds one, though the log is no longer', () => {
    const waiting = [{ role: 'you' as const }, { role: 'assistant' as const, pending: true }];
    const answered = [{ role: 'you' as const }, { role: 'assistant' as const, pending: false }];
    assert.equal(waiting.length, answered.length);
    assert.equal(countReplies(answered) - countReplies(waiting), 1);
  });
});
