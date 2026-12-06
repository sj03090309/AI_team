import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { RunBrief } from '../src/api/client';
import {
  buildListGroups,
  LIST_LABEL,
  matchesSearch,
  pickInitial,
  shortcutOf,
  visibleTaskIds,
  type ListOptions,
} from '../src/components/shell/list/listModel';
import {
  doneWord,
  folderNameOf,
  mineReason,
  retryAllFailure,
  runLine,
  stageSegments,
  taskTitle,
  waitInfo,
} from '../src/components/shell/list/rowText';
import { classifyAll, DONE_PREVIEW, groupRows, retryableIds, type QueueRow } from '../src/components/taskQueue/queueGroups';
import { makeTask } from './helpers';

const brief = (over: Partial<RunBrief> = {}): RunBrief => ({
  prNumber: null,
  prUrl: null,
  prMergedAt: null,
  lastPauseReason: null,
  currentStage: null,
  ...over,
});

const opts = (over: Partial<ListOptions> = {}): ListOptions => ({
  statusFilter: 'all',
  folder: null,
  search: '',
  doneOpen: false,
  ...over,
});

const rowsOf = (tasks: ReturnType<typeof makeTask>[], blocked: string[] = [], runs: Record<string, RunBrief> = {}): QueueRow[] =>
  classifyAll(tasks, { runs, blockedIds: new Set(blocked) });

/** A mixed list: one task in each of the four groups. */
function mixed(): QueueRow[] {
  return rowsOf([
    makeTask({ id: 'done1', status: 'completed', title: '끝난 일' }),
    makeTask({ id: 'wait1', status: 'pending', title: '기다리는 일' }),
    makeTask({ id: 'run1', status: 'running', title: '하는 일', workspacePath: '/p/other' }),
    makeTask({ id: 'mine1', status: 'failed', title: '멈춘 일' }),
  ]);
}

describe('task names', () => {
  test('the title when there is one, otherwise the request on one line', () => {
    assert.equal(taskTitle({ title: '로그인 고치기', prompt: 'x' }), '로그인 고치기');
    assert.equal(taskTitle({ title: '', prompt: '  첫 줄\n\n  둘째 줄  ' }), '첫 줄 둘째 줄');
  });

  test('a folder is called by its last name', () => {
    assert.equal(folderNameOf('/Users/me/projects/app'), 'app');
    assert.equal(folderNameOf('/'), '/');
  });
});

describe('search', () => {
  const task = { title: 'Fix Login 버튼', prompt: '로그인 화면의 버튼이 안 눌려요', workspacePath: '/Users/me/projects/ShopApp' };

  test('no words matches everything', () => {
    assert.ok(matchesSearch(task, ''));
    assert.ok(matchesSearch(task, '   '));
  });

  test('finds the title, the request and the folder name, in any case', () => {
    assert.ok(matchesSearch(task, 'fix login'));
    assert.ok(matchesSearch(task, 'LOGIN'));
    assert.ok(matchesSearch(task, '안 눌려요'));
    assert.ok(matchesSearch(task, 'shopapp'));
  });

  test('every word has to be there', () => {
    assert.ok(matchesSearch(task, '로그인 shopapp'));
    assert.ok(!matchesSearch(task, '로그인 결제'));
  });

  test('the folder path above the name does not count', () => {
    assert.ok(!matchesSearch(task, 'projects'));
  });
});

describe('the groups the list draws', () => {
  test('내 차례 → 일하는 중 → 기다리는 중 → 끝난 일, with the owner’s words', () => {
    const groups = buildListGroups(mixed(), opts());
    assert.deepEqual(groups.map((g) => g.key), ['mine', 'run', 'wait', 'done']);
    assert.deepEqual(groups.map((g) => g.label), ['내 차례', '일하는 중', '기다리는 중', '끝난 일']);
    assert.deepEqual(Object.values(LIST_LABEL), ['내 차례', '일하는 중', '기다리는 중', '끝난 일']);
  });

  test('a status filter keeps one group', () => {
    assert.deepEqual(buildListGroups(mixed(), opts({ statusFilter: 'run' })).map((g) => g.key), ['run']);
    assert.deepEqual(buildListGroups(mixed(), opts({ statusFilter: 'mine' })).map((g) => g.key), ['mine']);
  });

  test('a folder keeps only its tasks, and groups that empty out are left out', () => {
    const groups = buildListGroups(mixed(), opts({ folder: '/p/other' }));
    assert.deepEqual(groups.map((g) => g.key), ['run']);
  });

  test('a search keeps matching rows across groups', () => {
    const groups = buildListGroups(mixed(), opts({ search: '일' }));
    assert.equal(visibleTaskIds(groups).length, 4);
    const one = buildListGroups(mixed(), opts({ search: '멈춘' }));
    assert.deepEqual(visibleTaskIds(one), ['mine1']);
  });

  test('nothing matching leaves no groups at all', () => {
    assert.deepEqual(buildListGroups(mixed(), opts({ search: '없는낱말' })), []);
    assert.deepEqual(buildListGroups([], opts()), []);
  });

  test('filters and search combine', () => {
    assert.deepEqual(buildListGroups(mixed(), opts({ statusFilter: 'wait', search: '멈춘' })), []);
  });
});

describe('끝난 일 folding', () => {
  const many = (n: number) =>
    rowsOf(
      Array.from({ length: n }, (_, i) =>
        makeTask({ id: `d${i}`, status: 'completed', title: `끝 ${i}`, updatedAt: `2026-12-0${1 + (i % 9)}T00:00:00.000Z` }),
      ),
    );

  test('few finished tasks all show and nothing folds', () => {
    const [g] = buildListGroups(many(DONE_PREVIEW), opts());
    assert.equal(g.shown.length, DONE_PREVIEW);
    assert.equal(g.hiddenCount, 0);
    assert.equal(g.foldable, false);
  });

  test('more than the preview shows the preview and counts the rest', () => {
    const [g] = buildListGroups(many(DONE_PREVIEW + 3), opts());
    assert.equal(g.shown.length, DONE_PREVIEW);
    assert.equal(g.hiddenCount, 3);
    assert.equal(g.foldable, true);
  });

  test('opening shows them all, and the toggle stays so it can fold again', () => {
    const [g] = buildListGroups(many(DONE_PREVIEW + 3), opts({ doneOpen: true }));
    assert.equal(g.shown.length, DONE_PREVIEW + 3);
    assert.equal(g.hiddenCount, 0);
    assert.equal(g.foldable, true);
  });

  test('searching shows every match, not just the preview', () => {
    const [g] = buildListGroups(many(DONE_PREVIEW + 3), opts({ search: '끝' }));
    assert.equal(g.shown.length, DONE_PREVIEW + 3);
    assert.equal(g.foldable, false);
  });

  test('the newest finished task comes first', () => {
    const [g] = buildListGroups(
      rowsOf([
        makeTask({ id: 'old', status: 'completed', updatedAt: '2026-12-01T00:00:00.000Z' }),
        makeTask({ id: 'new', status: 'completed', updatedAt: '2026-12-05T00:00:00.000Z' }),
      ]),
      opts(),
    );
    assert.deepEqual(g.shown.map((r) => r.task.id), ['new', 'old']);
  });

  test('j/k only walk the rows that are drawn', () => {
    const groups = buildListGroups(many(DONE_PREVIEW + 3), opts());
    assert.equal(visibleTaskIds(groups).length, DONE_PREVIEW);
  });
});

describe('전부 다시 시도', () => {
  test('counts the stopped and the reviewed, not a PR waiting to land', () => {
    const rows = rowsOf(
      [
        makeTask({ id: 'f', status: 'failed' }),
        makeTask({ id: 'r', status: 'needs-review' }),
        makeTask({ id: 'p', status: 'paused', holdReason: 'plan-approval' }),
        makeTask({ id: 'm', status: 'completed', runId: 'r1' }),
      ],
      [],
      { r1: brief({ prNumber: 4 }) },
    );
    const mine = buildListGroups(rows, opts())[0];
    assert.equal(mine.key, 'mine');
    assert.equal(mine.rows.length, 4);
    assert.deepEqual(retryableIds(mine).sort(), ['f', 'r']);
  });

  test('a search narrows what "전부" means to what is on the screen', () => {
    const rows = rowsOf([
      makeTask({ id: 'f1', status: 'failed', title: '로그인' }),
      makeTask({ id: 'f2', status: 'failed', title: '결제' }),
    ]);
    const [mine] = buildListGroups(rows, opts({ search: '결제' }));
    assert.deepEqual(retryableIds(mine), ['f2']);
  });

  test('says how many did not go through and where to look', () => {
    assert.equal(retryAllFailure(3, 1), '3개 중 1개는 다시 시도하지 못했어요. 남아 있는 작업을 열어서 이유를 확인해 주세요.');
  });
});

describe('what opens first', () => {
  const pick = (rows: QueueRow[]) => pickInitial(groupRows(rows, null, true));

  test('the first task waiting on the owner', () => {
    const rows = rowsOf([
      makeTask({ id: 'run', status: 'running' }),
      makeTask({ id: 'old', status: 'failed', updatedAt: '2026-12-01T00:00:00.000Z' }),
      makeTask({ id: 'plan', status: 'paused', holdReason: 'plan-approval', updatedAt: '2026-12-02T00:00:00.000Z' }),
    ]);
    // 멈춤 sorts ahead of 계획 확인 inside 내 차례 — the list's own order decides.
    assert.deepEqual(pick(rows), { kind: 'task', id: 'old' });
  });

  test('else the first task being worked on', () => {
    const rows = rowsOf([makeTask({ id: 'wait', status: 'pending' }), makeTask({ id: 'run', status: 'running', workspacePath: '/p/x' })]);
    assert.deepEqual(pick(rows), { kind: 'task', id: 'run' });
  });

  test('else the form for a new task — also when only waiting or finished tasks exist, or none', () => {
    assert.deepEqual(pick(rowsOf([makeTask({ status: 'pending' }), makeTask({ status: 'completed' })])), { kind: 'page', page: 'new' });
    assert.deepEqual(pick([]), { kind: 'page', page: 'new' });
  });
});

describe('keys', () => {
  test('j k n / and Enter, arrows kept apart from letters', () => {
    assert.equal(shortcutOf('j', 'KeyJ'), 'next');
    assert.equal(shortcutOf('k', 'KeyK'), 'prev');
    assert.equal(shortcutOf('n', 'KeyN'), 'new');
    assert.equal(shortcutOf('/', 'Slash'), 'search');
    assert.equal(shortcutOf('Enter', 'Enter'), 'enter');
    assert.equal(shortcutOf('ArrowDown', 'ArrowDown'), 'nextArrow');
    assert.equal(shortcutOf('ArrowUp', 'ArrowUp'), 'prevArrow');
  });

  test('capital letters (caps lock) still count', () => {
    assert.equal(shortcutOf('J', 'KeyJ'), 'next');
  });

  test('with the Korean input on, the physical key is used', () => {
    assert.equal(shortcutOf('ㅓ', 'KeyJ'), 'next');
    assert.equal(shortcutOf('ㅏ', 'KeyK'), 'prev');
    assert.equal(shortcutOf('ㅜ', 'KeyN'), 'new');
  });

  test('the old single-row shortcuts are gone, and other keys mean nothing', () => {
    assert.equal(shortcutOf('a', 'KeyA'), null);
    assert.equal(shortcutOf('r', 'KeyR'), null);
    assert.equal(shortcutOf('Escape', 'Escape'), null);
    assert.equal(shortcutOf('1', 'Digit1'), null);
    assert.equal(shortcutOf(' ', 'Space'), null);
  });
});

describe('words on a card', () => {
  test('내 차례: one short line for what the owner has to do', () => {
    assert.equal(mineReason('plan'), '계획을 확인해 주세요');
    assert.equal(mineReason('review'), '바뀐 코드를 봐 주세요');
    assert.equal(mineReason('merge'), '이대로 반영할지 정해 주세요');
    assert.equal(mineReason('failed'), '멈췄어요 · 다시 시도할 수 있어요');
  });

  test('일하는 중: who, what, and how far', () => {
    assert.equal(runLine('backend', { n: 3, m: 5 }), '서버 담당이 기능을 만드는 중 · 5단계 중 3');
    assert.equal(runLine('pm', { n: 1, m: 4 }), '기획자가 계획을 세우는 중 · 4단계 중 1');
    assert.equal(runLine('techlead', { n: 4, m: 4 }), '팀장이 결과를 검토하는 중 · 4단계 중 4');
  });

  test('일하는 중: without a step count nothing is guessed; without a stage it is starting', () => {
    assert.equal(runLine('frontend', null), '화면 담당이 화면을 만드는 중');
    assert.equal(runLine(null, null), '시작하는 중');
    assert.equal(runLine('', undefined), '시작하는 중');
  });

  test('일하는 중: a stage nobody has a line for still reads as a sentence', () => {
    assert.equal(runLine('intern', { n: 2, m: 3 }), 'intern이 일하는 중 · 3단계 중 2');
  });

  test('stage bar: finished, current, the rest', () => {
    assert.deepEqual(stageSegments({ n: 3, m: 5 }), ['done', 'done', 'current', 'todo', 'todo']);
    assert.deepEqual(stageSegments({ n: 1, m: 3 }), ['current', 'todo', 'todo']);
    assert.deepEqual(stageSegments({ n: 3, m: 3 }), ['done', 'done', 'current']);
  });

  test('stage bar: an unknown length is one working cell', () => {
    assert.deepEqual(stageSegments(null), ['current']);
    assert.deepEqual(stageSegments(undefined), ['current']);
  });

  test('기다리는 중: the folder on the right, or 예약 when a schedule put it there', () => {
    assert.deepEqual(waitInfo({ kind: 'queued' }, false, 'app'), { side: 'app', sub: null });
    assert.deepEqual(waitInfo({ kind: 'behind' }, false, 'app'), { side: 'app', sub: null });
    assert.deepEqual(waitInfo({ kind: 'queued' }, true, 'app'), { side: '예약', sub: null });
  });

  test('기다리는 중: a task held by a stopped one says why, in the owner’s colour; a rest says it will go on', () => {
    assert.deepEqual(waitInfo({ kind: 'held' }, true, 'app'), { side: null, sub: { text: '앞 작업이 멈춰서 기다려요', tone: 'warn' } });
    assert.deepEqual(waitInfo({ kind: 'rest' }, false, 'app'), { side: null, sub: { text: '사용량이 풀리면 이어가요', tone: 'muted' } });
  });

  test('기다리는 중: the held kind is what classifyAll gives a blocked task', () => {
    const rows = rowsOf([makeTask({ id: 'f', status: 'failed', position: 1 }), makeTask({ id: 'p', status: 'pending', position: 2 })], ['p']);
    assert.equal(rows.find((r) => r.task.id === 'p')?.kind, 'held');
  });

  test('끝난 일: how it ended, in a word', () => {
    assert.deepEqual(doneWord('done'), { word: '완료', tone: 'ok' });
    assert.deepEqual(doneWord('merged'), { word: '완료', tone: 'ok' });
    assert.deepEqual(doneWord('cancelled'), { word: '취소', tone: 'muted' });
    assert.deepEqual(doneWord('failed'), { word: '실패', tone: 'danger' });
  });
});
