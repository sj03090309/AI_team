import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { StageRecord, TaskStatus } from '@aiteam/shared';
import {
  bannerFor,
  defaultTab,
  hasOpenPr,
  inputView,
  isWaitingForPlan,
  prOf,
  resolveTab,
  showsStopLine,
  stripCells,
  tabAfterKey,
  taskActions,
  visibleTabs,
  type BannerKind,
} from '../src/components/shell/detail/taskDetailModel';
import { PAGE_INFO, emptyTextFor } from '../src/components/shell/pages/pageModel';
import { makeTask } from './helpers';

const ALL_STATUSES: TaskStatus[] = ['pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled'];

function stage(role: string, status: StageRecord['status'], overrides: Partial<StageRecord> = {}): StageRecord {
  return { stage: role, role, status, startedAt: null, endedAt: null, commitSha: null, canRollbackTo: false, ...overrides };
}

describe('which tab opens first', () => {
  test('a plan waiting for OK opens 계획, a review opens 바뀐 코드, a running task 진행, a finished one 팀 대화', () => {
    assert.equal(defaultTab({ status: 'paused', holdReason: 'plan-approval' }), 'plan');
    assert.equal(defaultTab({ status: 'needs-review' }), 'code');
    assert.equal(defaultTab({ status: 'running' }), 'progress');
    assert.equal(defaultTab({ status: 'pending' }), 'progress');
    assert.equal(defaultTab({ status: 'completed' }), 'chat');
  });

  test('a usage-limit nap, a failure and a cancel open on 진행 — where it stopped is the story', () => {
    assert.equal(defaultTab({ status: 'paused', holdReason: null }), 'progress');
    assert.equal(defaultTab({ status: 'failed' }), 'progress');
    assert.equal(defaultTab({ status: 'cancelled' }), 'progress');
  });

  test('only a paused task can be waiting for the plan', () => {
    assert.equal(isWaitingForPlan({ status: 'paused', holdReason: 'plan-approval' }), true);
    assert.equal(isWaitingForPlan({ status: 'running', holdReason: 'plan-approval' }), false);
    assert.equal(isWaitingForPlan({ status: 'paused', holdReason: null }), false);
  });
});

describe('tab list', () => {
  test('화면 전후 exists only when the run has captures', () => {
    assert.deepEqual(visibleTabs(false), ['progress', 'plan', 'chat', 'code']);
    assert.deepEqual(visibleTabs(true), ['progress', 'plan', 'chat', 'code', 'captures']);
  });

  test('arrow keys wrap around, Home and End jump, other keys are left alone', () => {
    const tabs = visibleTabs(true);
    assert.equal(tabAfterKey(tabs, 'progress', 'ArrowRight'), 'plan');
    assert.equal(tabAfterKey(tabs, 'captures', 'ArrowRight'), 'progress');
    assert.equal(tabAfterKey(tabs, 'progress', 'ArrowLeft'), 'captures');
    assert.equal(tabAfterKey(tabs, 'chat', 'Home'), 'progress');
    assert.equal(tabAfterKey(tabs, 'chat', 'End'), 'captures');
    assert.equal(tabAfterKey(tabs, 'chat', 'Enter'), null);
    assert.equal(tabAfterKey([], 'chat', 'ArrowRight'), null);
  });

  test('a selected tab that disappeared falls back to 진행', () => {
    assert.equal(resolveTab(visibleTabs(false), 'captures'), 'progress');
    assert.equal(resolveTab(visibleTabs(true), 'captures'), 'captures');
  });
});

describe('the one 내 차례 card', () => {
  test('plan > failed > review > merge, and nothing for a task that is just going or done', () => {
    assert.equal(bannerFor({ status: 'paused', holdReason: 'plan-approval' }, false), 'plan');
    assert.equal(bannerFor({ status: 'failed' }, false), 'failed');
    assert.equal(bannerFor({ status: 'needs-review' }, false), 'review');
    assert.equal(bannerFor({ status: 'completed' }, true), 'merge');
    assert.equal(bannerFor({ status: 'completed' }, false), null);
    assert.equal(bannerFor({ status: 'running' }, false), null);
    assert.equal(bannerFor({ status: 'cancelled' }, false), null);
  });

  test('the stop line is not repeated where the card already says the reason', () => {
    assert.equal(showsStopLine({ status: 'failed' }, 'failed'), false);
    assert.equal(showsStopLine({ status: 'needs-review' }, 'review'), false);
    assert.equal(showsStopLine({ status: 'paused', holdReason: null }, null), true);
    assert.equal(showsStopLine({ status: 'cancelled' }, null), true);
    assert.equal(showsStopLine({ status: 'paused', holdReason: 'plan-approval' }, 'plan'), false);
    assert.equal(showsStopLine({ status: 'running' }, null), false);
    assert.equal(showsStopLine({ status: 'completed' }, null), false);
  });
});

describe('which buttons a task offers', () => {
  const plan = (status: TaskStatus, extra: { priority?: number; hasOpenPr?: boolean } = {}) => {
    const task = makeTask({ status, priority: extra.priority ?? 0 });
    const hasOpenPr = extra.hasOpenPr ?? false;
    const banner = bannerFor(task, hasOpenPr);
    return { banner, ...taskActions(task, { hasOpenPr, banner }) };
  };

  test('a running task: 그만두기 in the header, only the folder delete behind 더 보기', () => {
    const p = plan('running');
    assert.deepEqual(p.visible, ['cancel']);
    assert.deepEqual(p.more, ['deleteWorkspace']);
  });

  test('a pending task: 그만두기 up front; 요청 고치기, 먼저 하기, 목록에서 지우기 behind 더 보기', () => {
    const p = plan('pending');
    assert.deepEqual(p.visible, ['cancel']);
    assert.deepEqual(p.more, ['edit', 'bump', 'removeFromList', 'deleteWorkspace']);
  });

  test('a pending task already moved to the front has no 먼저 하기', () => {
    assert.deepEqual(plan('pending', { priority: 10 }).more, ['edit', 'removeFromList', 'deleteWorkspace']);
  });

  test('a failed task leaves 다시 시도 to the card, so the header repeats nothing', () => {
    const p = plan('failed');
    assert.equal(p.banner, 'failed');
    assert.deepEqual(p.visible, []);
    assert.deepEqual(p.more, ['removeFromList', 'deleteWorkspace']);
  });

  test('a cancelled task has no card, so 다시 시도 sits in the header', () => {
    const p = plan('cancelled');
    assert.equal(p.banner, null);
    assert.deepEqual(p.visible, ['retry']);
    assert.deepEqual(p.more, ['removeFromList', 'deleteWorkspace']);
  });

  test('a task to review: the card carries 받아들이기, the header keeps 다시 시도', () => {
    const p = plan('needs-review');
    assert.equal(p.banner, 'review');
    assert.deepEqual(p.visible, ['retry']);
    assert.ok(!p.more.includes('accept'));
  });

  test('a finished task with a PR waiting: the card carries 이대로 반영하기', () => {
    const p = plan('completed', { hasOpenPr: true });
    assert.equal(p.banner, 'merge');
    assert.deepEqual(p.visible, []);
    assert.ok(!p.more.includes('merge'));
  });

  test('a finished task with nothing to land only offers the list clean-up', () => {
    const p = plan('completed');
    assert.deepEqual(p.visible, []);
    assert.deepEqual(p.more, ['removeFromList', 'deleteWorkspace']);
  });

  test('a napping task can be stopped; a plan waiting for OK too', () => {
    assert.deepEqual(plan('paused').visible, ['cancel']);
    const waiting = taskActions({ status: 'paused', priority: 0, holdReason: 'plan-approval' }, { hasOpenPr: false, banner: 'plan' });
    assert.deepEqual(waiting.visible, ['cancel']);
  });

  test('no action appears twice, and 목록에서 지우기 never shows while running', () => {
    for (const status of ALL_STATUSES) {
      for (const hasOpenPr of [false, true]) {
        const task = makeTask({ status });
        const banner: BannerKind | null = bannerFor(task, hasOpenPr);
        const p = taskActions(task, { hasOpenPr, banner });
        const all = [...p.visible, ...p.more];
        assert.equal(new Set(all).size, all.length, `${status} ${hasOpenPr}`);
        assert.equal(all.includes('removeFromList'), status !== 'running', status);
        assert.ok(p.visible.length <= 2, status);
      }
    }
  });
});

describe('the one bottom input', () => {
  test('while the task is going it is a note to the team', () => {
    for (const status of ['running', 'paused'] as const) {
      const v = inputView({ status, runId: 'r1' }, { isLatest: true });
      assert.equal(v.mode, 'steer');
      assert.equal(v.label, '팀에게 한마디');
      assert.equal(v.enabled, true);
    }
  });

  test('before the run exists there is nowhere to send a note, and it says so', () => {
    const v = inputView({ status: 'pending', runId: null }, { isLatest: true });
    assert.equal(v.mode, 'steer');
    assert.equal(v.enabled, false);
    assert.match(v.hint ?? '', /아직 시작 전/);
  });

  test('a finished task is a follow-up — only the newest one in its folder', () => {
    const latest = inputView({ status: 'completed', runId: 'r1' }, { isLatest: true });
    assert.equal(latest.mode, 'followUp');
    assert.equal(latest.label, '이어서 시키기');
    assert.equal(latest.enabled, true);

    const older = inputView({ status: 'completed', runId: 'r1' }, { isLatest: false });
    assert.equal(older.enabled, false);
    assert.match(older.hint ?? '', /더 최근 작업/);
  });

  test('a stopped task cannot be followed up yet and the hint says what to do instead', () => {
    const review = inputView({ status: 'needs-review', runId: 'r1' }, { isLatest: true });
    assert.equal(review.enabled, false);
    assert.match(review.hint ?? '', /받아들이면/);
    for (const status of ['failed', 'cancelled'] as const) {
      const v = inputView({ status, runId: 'r1' }, { isLatest: true });
      assert.equal(v.mode, 'followUp');
      assert.equal(v.enabled, false);
      assert.match(v.hint ?? '', /다시 시도/);
    }
  });

  test('every state has a label, a placeholder and a sending word', () => {
    for (const status of ALL_STATUSES) {
      const v = inputView({ status, runId: 'r1' }, { isLatest: true });
      assert.ok(v.label && v.placeholder && v.submitLabel && v.busyLabel, status);
    }
  });
});

describe('stage strip', () => {
  const at = (m: number, s = 0) => new Date(2026, 11, 6, 21, m, s).toISOString();

  test('a finished stage says how long it took; a running one says it is running; the rest wait', () => {
    const cells = stripCells({ status: 'running' }, [
      stage('pm', 'completed', { startedAt: at(0, 0), endedAt: at(0, 54) }),
      stage('backend', 'running', { startedAt: at(1) }),
      stage('qa', 'pending'),
    ]);
    assert.deepEqual(
      cells.map((c) => [c.label, c.state, c.tone]),
      [
        ['기획자', '끝남 54초', 'done'],
        ['서버 담당', '하는 중', 'current'],
        ['테스트 담당', '아직', 'rest'],
      ],
    );
  });

  test('a finished stage with no usable times has no length', () => {
    const [cell] = stripCells({ status: 'completed' }, [stage('pm', 'completed')]);
    assert.equal(cell.state, '끝남');
  });

  test('a stage still marked running while the task is not running is shown as stopped, not live', () => {
    for (const status of ['paused', 'failed', 'cancelled', 'pending'] as const) {
      const [cell] = stripCells({ status }, [stage('backend', 'running')]);
      assert.equal(cell.tone, 'rest', status);
      assert.equal(cell.state, '멈춰 있음', status);
    }
  });

  test('a plan waiting for OK marks the next stage as the owner’s turn', () => {
    const cells = stripCells({ status: 'paused', holdReason: 'plan-approval' }, [
      stage('pm', 'completed'),
      stage('backend', 'pending'),
      stage('qa', 'pending'),
    ]);
    assert.deepEqual(
      cells.map((c) => c.tone),
      ['done', 'turn', 'rest'],
    );
    assert.equal(cells[1].state, '내 확인 기다림');
  });

  test('a task waiting for review marks the last finished stage as the owner’s turn', () => {
    const cells = stripCells({ status: 'needs-review' }, [
      stage('pm', 'completed'),
      stage('backend', 'completed'),
      stage('techlead', 'completed'),
    ]);
    assert.deepEqual(
      cells.map((c) => c.tone),
      ['done', 'done', 'turn'],
    );
    assert.equal(cells[2].state, '내가 볼 차례');
  });

  test('a failed stage is marked in words too', () => {
    const [cell] = stripCells({ status: 'failed' }, [stage('qa', 'failed')]);
    assert.equal(cell.tone, 'danger');
    assert.equal(cell.state, '실패');
  });

  test('every cell carries a state in words — colour is never the only signal', () => {
    const cells = stripCells({ status: 'running' }, [
      stage('pm', 'completed'),
      stage('designer', 'skipped'),
      stage('backend', 'running'),
      stage('qa', 'failed'),
      stage('techlead', 'pending'),
    ]);
    for (const c of cells) assert.ok(c.state.length > 0 && c.label.length > 0);
    assert.equal(new Set(cells.map((c) => c.key)).size, cells.length);
  });
});

describe('pages', () => {
  test('every page has a title and a one-line description', () => {
    for (const [page, info] of Object.entries(PAGE_INFO)) {
      assert.ok(info.title.length > 0, page);
      assert.ok(info.description.length > 0 && !info.description.includes('\n'), page);
    }
  });

  test('the three list pages say something when their list is known to be empty — and only then', () => {
    for (const page of ['backlog', 'lessons', 'study'] as const) {
      assert.ok(emptyTextFor(page, 0));
      assert.equal(emptyTextFor(page, 3), null);
      assert.equal(emptyTextFor(page, null), null);
    }
    assert.equal(emptyTextFor('achievements', 0), null);
  });
});

describe('the pull request shown in the pane', () => {
  const none = { prNumber: null, prUrl: null, prMergedAt: null };

  test('nothing from either side means no PR', () => {
    assert.equal(prOf(undefined, undefined), null);
    assert.equal(prOf(none, none), null);
    assert.equal(prOf(undefined, none), null);
  });

  test('the task list copy wins when it has a PR; otherwise the fetched run fills in', () => {
    const fresh = { prNumber: 7, prUrl: 'https://github.com/o/r/pull/7', prMergedAt: '2026-05-01T00:00:00Z' };
    const stale = { prNumber: 7, prUrl: 'https://github.com/o/r/pull/7', prMergedAt: null };
    assert.equal(prOf(fresh, stale)?.mergedAt, '2026-05-01T00:00:00Z');
    assert.equal(prOf(none, stale)?.number, 7);
    assert.equal(prOf(undefined, stale)?.url, 'https://github.com/o/r/pull/7');
  });

  test('only http(s) addresses become links', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', 'file:///etc/passwd']) {
      assert.equal(prOf({ prNumber: 3, prUrl: bad, prMergedAt: null }, undefined)?.url, null, bad);
    }
    assert.equal(prOf({ prNumber: null, prUrl: 'http://localhost/pr/1', prMergedAt: null }, undefined)?.url, 'http://localhost/pr/1');
  });

  test('a PR is open only while it has a number and nobody has landed it', () => {
    assert.equal(hasOpenPr(null), false);
    assert.equal(hasOpenPr({ number: 4, url: null, mergedAt: null }), true);
    assert.equal(hasOpenPr({ number: 4, url: null, mergedAt: '2026-05-01T00:00:00Z' }), false);
    assert.equal(hasOpenPr({ number: null, url: 'https://x.test/pr', mergedAt: null }), false);
  });
});
