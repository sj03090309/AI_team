import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { QuotaState } from '@aiteam/shared';
import type { RunBrief } from '../src/api/client';
import {
  effectiveFolder,
  filterCounts,
  folderNavRows,
  PAGE_LINKS,
  rowsInFolder,
  STATUS_FILTERS,
} from '../src/components/shell/nav/navModel';
import { claudeUsage, codexUsage, refillText } from '../src/components/shell/nav/usageModel';
import { classifyAll, groupCounts } from '../src/components/taskQueue/queueGroups';
import { makeTask } from './helpers';

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const at = (minutesFromNow: number) => new Date(NOW + minutesFromNow * 60_000).toISOString();

const quota = (over: Partial<QuotaState> = {}): QuotaState => ({
  windowTokensUsed: 0,
  windowStartedAt: null,
  windowResetAt: null,
  sleeping: false,
  sleepUntil: null,
  lastRateLimitAt: null,
  activeTaskId: null,
  activeRunId: null,
  consecutiveFailures: 0,
  updatedAt: at(0),
  ...over,
});

describe('status filters and their counts', () => {
  test('five filters in the order the owner reads them', () => {
    assert.deepEqual(
      STATUS_FILTERS.map((f) => f.label),
      ['전체', '내 차례', '일하는 중', '기다리는 중', '끝난 일'],
    );
  });

  test('전체 is the four groups added up', () => {
    assert.deepEqual(filterCounts({ mine: 2, run: 1, wait: 3, done: 4 }), { all: 10, mine: 2, run: 1, wait: 3, done: 4 });
  });

  test('counts follow the folder the list is narrowed to', () => {
    const rows = classifyAll(
      [
        makeTask({ id: 'a1', status: 'failed', workspacePath: '/p/a' }),
        makeTask({ id: 'a2', status: 'running', workspacePath: '/p/a' }),
        makeTask({ id: 'b1', status: 'failed', workspacePath: '/p/b' }),
        makeTask({ id: 'b2', status: 'completed', workspacePath: '/p/b' }),
      ],
      { runs: {}, blockedIds: new Set() },
    );
    assert.equal(filterCounts(groupCounts(rowsInFolder(rows, null))).all, 4);
    assert.deepEqual(filterCounts(groupCounts(rowsInFolder(rows, '/p/a'))), { all: 2, mine: 1, run: 1, wait: 0, done: 0 });
    assert.deepEqual(filterCounts(groupCounts(rowsInFolder(rows, '/p/b'))), { all: 2, mine: 1, run: 0, wait: 0, done: 1 });
  });
});

describe('the folder the list is narrowed to', () => {
  const tasks = [{ workspacePath: '/p/a' }, { workspacePath: '/p/b' }];
  test('a picked folder that still has tasks stays', () => {
    assert.equal(effectiveFolder(tasks, '/p/a'), '/p/a');
  });
  test('one that no longer has any, or none picked, means every folder', () => {
    assert.equal(effectiveFolder(tasks, '/p/gone'), null);
    assert.equal(effectiveFolder(tasks, null), null);
    assert.equal(effectiveFolder([], '/p/a'), null);
  });
});

describe('folder rows', () => {
  test('the folder that needs the owner comes first, with its marks in words', () => {
    const rows = folderNavRows(
      [
        makeTask({ workspacePath: '/p/quiet', status: 'completed', updatedAt: '2026-12-05T00:00:00.000Z' }),
        makeTask({ workspacePath: '/p/stuck', status: 'failed' }),
        makeTask({ workspacePath: '/p/busy', status: 'running' }),
      ],
      new Set(),
      {},
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      ['stuck', 'busy', 'quiet'],
    );
    assert.deepEqual(rows[0].marks.map((m) => m.title), ['멈춤 1']);
    assert.deepEqual(rows[1].marks.map((m) => m.title), ['진행 중 1']);
  });

  test('two folders with the same last name keep their parent in the label', () => {
    const rows = folderNavRows(
      [makeTask({ workspacePath: '/work/app' }), makeTask({ workspacePath: '/play/app' })],
      new Set(),
      {},
    );
    assert.deepEqual(rows.map((r) => r.label).sort(), ['play/app', 'work/app']);
  });

  test('a folder with several tasks is still one row, and shows at most two marks', () => {
    const rows = folderNavRows(
      [
        makeTask({ workspacePath: '/p/a', status: 'needs-review' }),
        makeTask({ workspacePath: '/p/a', status: 'failed' }),
        makeTask({ workspacePath: '/p/a', status: 'running' }),
        makeTask({ workspacePath: '/p/a', status: 'pending' }),
      ],
      new Set(),
      {},
    );
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].marks.map((m) => m.title), ['내 차례 1', '멈춤 1']);
  });

  test('a plan waiting for approval counts as needing the owner', () => {
    const [row] = folderNavRows([makeTask({ workspacePath: '/p/a', status: 'paused', holdReason: 'plan-approval' })], new Set(), {});
    assert.deepEqual(row.marks.map((m) => m.title), ['내 차례 1']);
  });

  test('a run with a PR still to land needs the owner too', () => {
    const [row] = folderNavRows(
      [makeTask({ workspacePath: '/p/a', status: 'completed', runId: 'r1' })],
      new Set(),
      { r1: brief({ prNumber: 3 }) },
    );
    assert.deepEqual(row.marks.map((m) => m.title), ['내 차례 1']);
  });
});

describe('page links', () => {
  test('the six pages, in order; 사무실, 팀 대화 and 비서 are not here', () => {
    assert.deepEqual(
      PAGE_LINKS.map((p) => p.key),
      ['schedules', 'backlog', 'lessons', 'study', 'achievements', 'phone'],
    );
    const labels = PAGE_LINKS.map((p) => p.label);
    for (const gone of ['사무실', '팀 대화', '비서']) assert.ok(!labels.includes(gone));
  });

  test('only 예약 and 할 일 제안 carry a count', () => {
    assert.deepEqual(
      PAGE_LINKS.filter((p) => p.count).map((p) => [p.key, p.count]),
      [
        ['schedules', 'schedules'],
        ['backlog', 'backlog'],
      ],
    );
  });
});

describe('refill text', () => {
  test('hours and minutes', () => {
    assert.equal(refillText(130 * 60_000), '2시간 10분 뒤 다시 채워져요');
  });
  test('whole hours drop the minutes', () => {
    assert.equal(refillText(120 * 60_000), '2시간 뒤 다시 채워져요');
  });
  test('under an hour is minutes only, and never says 0분 while time is left', () => {
    assert.equal(refillText(45 * 60_000), '45분 뒤 다시 채워져요');
    assert.equal(refillText(20_000), '1분 뒤 다시 채워져요');
    assert.equal(refillText(61_000), '2분 뒤 다시 채워져요');
  });
});

describe('Claude usage card', () => {
  test('before the first load it is only a placeholder', () => {
    assert.equal(claudeUsage(null, false, NOW).kind, 'loading');
  });

  test('a failed load says so instead of showing an empty bar', () => {
    const u = claudeUsage(null, true, NOW);
    assert.equal(u.kind, 'unknown');
    assert.equal(u.text, '사용량을 불러오지 못했어요');
  });

  test('an open window shows how far it has run and when it refills', () => {
    const u = claudeUsage(quota({ windowStartedAt: at(-170), windowResetAt: at(130) }), true, NOW);
    assert.equal(u.kind, 'window');
    assert.equal(u.text, '2시간 10분 뒤 다시 채워져요');
    assert.ok(Math.abs(u.frac - 170 / 300) < 0.001);
  });

  test('resting: a full bar and the time it starts again', () => {
    const u = claudeUsage(quota({ sleeping: true, sleepUntil: at(90) }), true, NOW);
    assert.equal(u.kind, 'sleeping');
    assert.equal(u.frac, 1);
    assert.match(u.text, /^사용량을 다 썼어요 · .+에 다시 시작해요$/);
  });

  test('resting with no usable wake time still says it will start again', () => {
    for (const sleepUntil of [null, at(-5)]) {
      const u = claudeUsage(quota({ sleeping: true, sleepUntil }), true, NOW);
      assert.equal(u.text, '사용량을 다 썼어요 · 곧 다시 시작해요');
    }
  });

  test('no window open (nothing run yet, or the last one ran out) reads as not used', () => {
    for (const q of [quota(), quota({ windowStartedAt: at(-400), windowResetAt: at(-100) })]) {
      const u = claudeUsage(q, true, NOW);
      assert.equal(u.kind, 'idle');
      assert.equal(u.frac, 0);
      assert.equal(u.text, '아직 쓰지 않았어요');
    }
  });
});

describe('Codex line', () => {
  test('absent when the server reports no Codex window', () => {
    assert.equal(codexUsage(quota(), NOW), null);
    assert.equal(codexUsage(null, NOW), null);
  });

  test('shows how much has been used, or that nothing has', () => {
    assert.deepEqual(codexUsage(quota({ codex: { sleeping: false, sleepUntil: null, windowTokensUsed: 120_000 } }), NOW), {
      resting: false,
      text: '12만 사용',
    });
    assert.equal(codexUsage(quota({ codex: { sleeping: false, sleepUntil: null, windowTokensUsed: 0 } }), NOW)?.text, '아직 쓰지 않았어요');
  });

  test('resting is said in words, with the wake time when known', () => {
    const resting = codexUsage(quota({ codex: { sleeping: true, sleepUntil: at(30), windowTokensUsed: 5 } }), NOW);
    assert.equal(resting?.resting, true);
    assert.match(resting?.text ?? '', /^쉬는 중 · .+에 다시$/);
    assert.equal(codexUsage(quota({ codex: { sleeping: true, sleepUntil: null, windowTokensUsed: 5 } }), NOW)?.text, '쉬는 중');
  });
});
