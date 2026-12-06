import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RunBrief } from '../src/api/client';
import {
  ageLabel,
  classifyAll,
  DONE_PREVIEW,
  elapsedLabel,
  folderLabels,
  folderMarks,
  groupCounts,
  groupRows,
  retryableIds,
  stageBar,
  stageProgress,
  timeText,
  visibleRows,
  type QueueContext,
  type QueueRow,
} from '../src/components/taskQueue/queueGroups';
import { folderSummaries } from '../src/components/taskQueue/taskQueueModel';
import { makeTask } from './helpers';

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

const ctx = (over: Partial<QueueContext> = {}): QueueContext => ({ runs: {}, blockedIds: new Set(), ...over });
const byId = (rows: QueueRow[], id: string) => rows.find((r) => r.task.id === id)!;

describe('which group a task is in', () => {
  test('needs-review, failed and a plan waiting for approval are 내 차례', () => {
    const rows = classifyAll(
      [
        makeTask({ id: 'rv', status: 'needs-review' }),
        makeTask({ id: 'fl', status: 'failed' }),
        makeTask({ id: 'pl', status: 'paused', holdReason: 'plan-approval' }),
      ],
      ctx(),
    );
    assert.deepEqual(rows.map((r) => r.group), ['mine', 'mine', 'mine']);
    assert.equal(byId(rows, 'pl').state, '계획 확인');
    assert.equal(byId(rows, 'fl').state, '멈춤');
    assert.equal(byId(rows, 'rv').state, '봐주세요');
  });

  test('a paused task without a hold reason is a rate-limit rest, in 대기', () => {
    const [r] = classifyAll([makeTask({ status: 'paused' })], ctx());
    assert.equal(r.group, 'wait');
    assert.equal(r.kind, 'rest');
  });

  test('finished with a PR still to land is 내 차례 (올리면 끝); once landed it is 끝남', () => {
    const open = makeTask({ id: 'open', status: 'completed', runId: 'r1' });
    const landed = makeTask({ id: 'landed', status: 'completed', runId: 'r2' });
    const plain = makeTask({ id: 'plain', status: 'completed', runId: 'r3' });
    const rows = classifyAll([open, landed, plain], {
      ...ctx(),
      runs: {
        r1: brief({ prNumber: 7 }),
        r2: brief({ prNumber: 8, prMergedAt: '2026-12-01T00:00:00.000Z' }),
        r3: brief(),
      },
    });
    assert.equal(byId(rows, 'open').group, 'mine');
    assert.equal(byId(rows, 'open').state, '올리면 끝');
    assert.equal(byId(rows, 'landed').group, 'done');
    assert.equal(byId(rows, 'landed').state, '반영됨');
    assert.equal(byId(rows, 'plain').state, '끝');
  });

  test('running is 진행 중; completed and cancelled are 끝남', () => {
    const rows = classifyAll(
      [
        makeTask({ id: 'run', status: 'running' }),
        makeTask({ id: 'ok', status: 'completed' }),
        makeTask({ id: 'no', status: 'cancelled' }),
      ],
      ctx(),
    );
    assert.deepEqual(rows.map((r) => r.group), ['run', 'done', 'done']);
    assert.equal(byId(rows, 'no').state, '취소함');
  });
});

describe('what a waiting row says', () => {
  test('대기 n번 counts only the tasks that would start next, in scheduler order', () => {
    const rows = classifyAll(
      [
        makeTask({ id: 'busy', status: 'running', workspacePath: '/p/a', title: '내보내기' }),
        makeTask({ id: 'behind', status: 'pending', workspacePath: '/p/a' }),
        makeTask({ id: 'second', status: 'pending', workspacePath: '/p/b', priority: 0 }),
        makeTask({ id: 'first', status: 'pending', workspacePath: '/p/c', priority: 10 }),
      ],
      ctx(),
    );
    assert.equal(byId(rows, 'behind').state, '「내보내기」 끝나면 시작');
    assert.equal(byId(rows, 'first').state, '대기 1번');
    assert.equal(byId(rows, 'second').state, '대기 2번');
  });

  test('a task that runs in its own workspace does not wait for the folder', () => {
    const rows = classifyAll(
      [
        makeTask({ status: 'running', workspacePath: '/p/a' }),
        makeTask({ id: 'iso', status: 'pending', workspacePath: '/p/a', isolated: true }),
      ],
      ctx(),
    );
    assert.equal(byId(rows, 'iso').state, '대기 1번');
  });

  test('a held task names the failure it waits on, and the failed row counts what waits on it', () => {
    const failed = makeTask({ id: 'bad', status: 'failed', workspacePath: '/p/a', title: '색인 개선' });
    const held = makeTask({ id: 'held', status: 'pending', workspacePath: '/p/a' });
    const rows = classifyAll([failed, held], { ...ctx(), blockedIds: new Set(['held']) });
    assert.equal(byId(rows, 'held').kind, 'held');
    assert.equal(byId(rows, 'held').state, '「색인 개선」이 풀리면 이어가요');
    assert.match(byId(rows, 'bad').note ?? '', /뒤에 1개가 이 일을 기다려요/);
    assert.equal(byId(rows, 'held').group, 'wait');
  });
});

describe('what a running row says', () => {
  test('stage n/m with a bar and the role, when the stage list is known', () => {
    const t = makeTask({ status: 'running', runId: 'r1' });
    const [r] = classifyAll([t], {
      ...ctx(),
      runs: { r1: brief({ currentStage: 'backend' }) },
      progress: { r1: { n: 3, m: 6 } },
    });
    assert.equal(r.state, '▰▰▰▱▱▱ 3/6 서버 담당');
  });

  test('without the stage list it says whose turn it is; without a stage, that it is starting', () => {
    const a = makeTask({ id: 'a', status: 'running', runId: 'r1' });
    const b = makeTask({ id: 'b', status: 'running', runId: 'r2' });
    const rows = classifyAll([a, b], { ...ctx(), runs: { r1: brief({ currentStage: 'qa' }), r2: brief() } });
    assert.equal(byId(rows, 'a').state, '테스트 담당 차례');
    assert.equal(byId(rows, 'b').state, '시작하는 중');
  });

  test('stageBar and stageProgress', () => {
    assert.equal(stageBar(2, 5), '▰▰▱▱▱');
    assert.equal(stageBar(9, 3), '▰▰▰');
    assert.equal(stageBar(-1, 2), '▱▱');
    const stages = [
      { stage: 'pm', status: 'completed' },
      { stage: 'designer', status: 'skipped' },
      { stage: 'backend', status: 'running' },
      { stage: 'qa', status: 'pending' },
    ];
    assert.deepEqual(stageProgress(stages, 'backend'), { n: 2, m: 3 });
    assert.equal(stageProgress(stages, 'designer'), null);
    assert.equal(stageProgress(stages, 'nope'), null);
    assert.equal(stageProgress([], 'pm'), null);
    assert.equal(stageProgress(stages, null), null);
  });
});

describe('grouping, order and folding', () => {
  const t = (id: string, over: Parameters<typeof makeTask>[0]) => makeTask({ id, ...over });
  const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;

  test('groups come in the fixed order and empty ones are left out', () => {
    const rows = classifyAll([t('c', { status: 'completed' }), t('p', { status: 'pending' }), t('f', { status: 'failed' })], ctx());
    assert.deepEqual(groupRows(rows, null, false).map((g) => g.key), ['mine', 'wait', 'done']);
  });

  test('내 차례 puts what blocks first: failed, plan, review, merge; newest first inside a kind', () => {
    const rows = classifyAll(
      [
        t('rv-old', { status: 'needs-review', updatedAt: day(1) }),
        t('rv-new', { status: 'needs-review', updatedAt: day(3) }),
        t('mg', { status: 'completed', runId: 'r1' }),
        t('pl', { status: 'paused', holdReason: 'plan-approval' }),
        t('fl', { status: 'failed' }),
      ],
      { ...ctx(), runs: { r1: brief({ prNumber: 1 }) } },
    );
    const [mine] = groupRows(rows, null, false);
    assert.deepEqual(mine.rows.map((r) => r.task.id), ['fl', 'pl', 'rv-new', 'rv-old', 'mg']);
  });

  test('대기 lists resting first, then queue order, held last', () => {
    const rows = classifyAll(
      [
        t('held', { status: 'pending', workspacePath: '/p/a', position: 50 }),
        t('bad', { status: 'failed', workspacePath: '/p/a', position: 10 }),
        t('q2', { status: 'pending', workspacePath: '/p/b', position: 30 }),
        t('q1', { status: 'pending', workspacePath: '/p/c', position: 20 }),
        t('rest', { status: 'paused', workspacePath: '/p/d', position: 40 }),
      ],
      { ...ctx(), blockedIds: new Set(['held']) },
    );
    const wait = groupRows(rows, null, false).find((g) => g.key === 'wait')!;
    assert.deepEqual(wait.rows.map((r) => r.task.id), ['rest', 'q1', 'q2', 'held']);
  });

  test('끝남 is a header only while folded; open it shows the newest five and counts the rest', () => {
    const done = Array.from({ length: 8 }, (_, i) => t(`d${i}`, { status: 'completed', updatedAt: `2026-12-0${i + 1}T00:00:00.000Z` }));
    const rows = classifyAll(done, ctx());
    const folded = groupRows(rows, null, false)[0];
    assert.equal(folded.rows.length, 8);
    assert.equal(folded.shown.length, 0);
    assert.equal(folded.hiddenCount, 0);
    const open = groupRows(rows, null, true)[0];
    assert.equal(open.shown.length, DONE_PREVIEW);
    assert.deepEqual(open.shown.map((r) => r.task.id), ['d7', 'd6', 'd5', 'd4', 'd3']);
    assert.equal(open.hiddenCount, 3);
  });

  test('a folder filter narrows the rows but not what "대기 n번" means', () => {
    const rows = classifyAll(
      [t('a', { status: 'pending', workspacePath: '/p/a', position: 1 }), t('b', { status: 'pending', workspacePath: '/p/b', position: 2 })],
      ctx(),
    );
    const only = groupRows(rows, '/p/b', false);
    assert.equal(only.length, 1);
    assert.equal(only[0].rows[0].state, '대기 2번');
  });

  test('j/k order is the drawn order — folded 끝남 contributes nothing', () => {
    const rows = classifyAll([t('d', { status: 'completed' }), t('r', { status: 'running' }), t('f', { status: 'failed' })], ctx());
    assert.deepEqual(visibleRows(groupRows(rows, null, false)).map((r) => r.task.id), ['f', 'r']);
    assert.deepEqual(visibleRows(groupRows(rows, null, true)).map((r) => r.task.id), ['f', 'r', 'd']);
  });

  test('counts per group over the whole list; retry-all covers stopped work only', () => {
    const rows = classifyAll(
      [
        t('f', { status: 'failed' }),
        t('rv', { status: 'needs-review' }),
        t('pl', { status: 'paused', holdReason: 'plan-approval' }),
        t('r', { status: 'running' }),
      ],
      ctx(),
    );
    assert.deepEqual(groupCounts(rows), { mine: 3, run: 1, wait: 0, done: 0 });
    assert.deepEqual(retryableIds(groupRows(rows, null, false)[0]), ['f', 'rv']);
  });
});

describe('times', () => {
  const at = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

  test('ageLabel: just now, minutes, hours, yesterday, then the date', () => {
    const now = at(2026, 12, 6, 15, 0);
    assert.equal(ageLabel(new Date(now - 20_000).toISOString(), now), '방금');
    assert.equal(ageLabel(new Date(now - 12 * 60_000).toISOString(), now), '12분 전');
    assert.equal(ageLabel(new Date(now - 2 * 3_600_000).toISOString(), now), '2시간 전');
    assert.equal(ageLabel(new Date(at(2026, 12, 5, 9)).toISOString(), now), '어제');
    assert.equal(ageLabel(new Date(at(2026, 10, 13, 9)).toISOString(), now), '10/13');
    assert.equal(ageLabel(new Date(at(2025, 7, 30, 9)).toISOString(), now), '25/7/30');
    assert.equal(ageLabel('nonsense', now), '');
  });

  test('elapsedLabel and the time column: running counts up, waiting is blank, the rest say when', () => {
    assert.equal(elapsedLabel(18), '18분째');
    assert.equal(elapsedLabel(0), '방금 시작');
    assert.equal(elapsedLabel(125), '2시간째');
    const now = at(2026, 12, 6, 15, 0);
    const iso = new Date(now - 18 * 60_000).toISOString();
    const rows = classifyAll(
      [
        makeTask({ id: 'r', status: 'running', updatedAt: iso }),
        makeTask({ id: 'w', status: 'pending' }),
        makeTask({ id: 'f', status: 'failed', updatedAt: iso }),
      ],
      ctx(),
    );
    assert.equal(timeText(byId(rows, 'r'), now), '18분째');
    assert.equal(timeText(byId(rows, 'w'), now), '');
    assert.equal(timeText(byId(rows, 'f'), now), '18분 전');
  });
});

describe('folder tabs', () => {
  test('marks: glyph + count per kind; a quiet folder shows ✓', () => {
    const none = { review: 0, failed: 0, running: 0, held: 0, waiting: 0, done: 0 };
    assert.deepEqual(folderMarks({ ...none, review: 1, running: 2, waiting: 3, held: 1 }).map((m) => m.text), ['!1', '●2', '‖1', '·2']);
    assert.deepEqual(folderMarks({ ...none, done: 4 }).map((m) => m.text), ['✓']);
    assert.deepEqual(folderMarks(none), []);
  });

  test('two folders with the same name get their parent in the label', () => {
    const labels = folderLabels(['/a/web', '/b/web', '/a/api']);
    assert.equal(labels.get('/a/web'), 'a/web');
    assert.equal(labels.get('/b/web'), 'b/web');
    assert.equal(labels.get('/a/api'), 'api');
  });

  test('with runs, a plan waiting and a PR to land count as needing the owner', () => {
    const tasks = [
      makeTask({ workspacePath: '/p/a', status: 'paused', holdReason: 'plan-approval' }),
      makeTask({ workspacePath: '/p/a', status: 'completed', runId: 'r1' }),
      makeTask({ workspacePath: '/p/a', status: 'completed', runId: 'r2' }),
    ];
    const runs = {
      r1: { prNumber: 3, prMergedAt: null },
      r2: { prNumber: 4, prMergedAt: '2026-12-01T00:00:00.000Z' },
    };
    const [withRuns] = folderSummaries(tasks, new Set(), runs);
    assert.deepEqual([withRuns.review, withRuns.waiting, withRuns.done, withRuns.needsMe], [2, 0, 1, 2]);
    const [without] = folderSummaries(tasks, new Set());
    assert.deepEqual([without.review, without.waiting, without.done], [0, 1, 2]);
  });
});
