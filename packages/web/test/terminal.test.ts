import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { filterTasks, folderSummaries, moveSelection } from '../src/components/taskQueue/taskQueueModel';
import { clock, gauge, hm, WINDOW_MS, windowProgress } from '../src/quotaWindow';
import { makeTask } from './helpers';

describe('filterTasks with a folder (M54)', () => {
  test('narrows to the picked folder, null keeps every folder', () => {
    const a = makeTask({ workspacePath: '/p/a' });
    const b = makeTask({ workspacePath: '/p/b' });
    assert.deepEqual(filterTasks([a, b], 'all', '', '/p/a'), [a]);
    assert.deepEqual(filterTasks([a, b], 'all', ''), [a, b]);
    assert.deepEqual(filterTasks([a, b], 'all', '', null), [a, b]);
  });

  test('folder, status chip and search all apply together', () => {
    const done = makeTask({ workspacePath: '/p/a', status: 'completed', title: '로그인' });
    const live = makeTask({ workspacePath: '/p/a', status: 'running', title: '로그인 화면' });
    const other = makeTask({ workspacePath: '/p/b', status: 'running', title: '로그인' });
    assert.deepEqual(filterTasks([done, live, other], 'active', '로그인', '/p/a'), [live]);
  });
});

describe('folderSummaries (M54)', () => {
  test('counts each status once; held is a subset of waiting; cancelled counts nowhere', () => {
    const tasks = [
      makeTask({ workspacePath: '/p/app', status: 'running' }),
      makeTask({ workspacePath: '/p/app', status: 'pending', id: 'held' }),
      makeTask({ workspacePath: '/p/app', status: 'pending' }),
      makeTask({ workspacePath: '/p/app', status: 'needs-review' }),
      makeTask({ workspacePath: '/p/app', status: 'failed' }),
      makeTask({ workspacePath: '/p/app', status: 'completed' }),
      makeTask({ workspacePath: '/p/app', status: 'cancelled' }),
    ];
    const [f] = folderSummaries(tasks, new Set(['held']));
    assert.equal(f.name, 'app');
    assert.deepEqual(
      [f.running, f.waiting, f.held, f.review, f.failed, f.done, f.needsMe],
      [1, 2, 1, 1, 1, 1, 2],
    );
  });

  test('folders needing the owner first, then busy ones, then by last change', () => {
    const tasks = [
      makeTask({ workspacePath: '/p/quiet', status: 'completed', updatedAt: '2026-12-05T00:00:00.000Z' }),
      makeTask({ workspacePath: '/p/busy', status: 'running', updatedAt: '2026-12-01T00:00:00.000Z' }),
      makeTask({ workspacePath: '/p/stuck', status: 'failed', updatedAt: '2026-11-01T00:00:00.000Z' }),
      makeTask({ workspacePath: '/p/old', status: 'completed', updatedAt: '2026-10-01T00:00:00.000Z' }),
    ];
    assert.deepEqual(
      folderSummaries(tasks, new Set()).map((f) => f.name),
      ['stuck', 'busy', 'quiet', 'old'],
    );
  });

  test('a trailing slash still yields the folder name', () => {
    assert.equal(folderSummaries([makeTask({ workspacePath: '/p/app/' })], new Set())[0].name, 'app');
  });
});

describe('moveSelection (M54)', () => {
  const ids = ['a', 'b', 'c'];
  test('j from nothing lands on the first row, k on the last', () => {
    assert.equal(moveSelection(ids, null, 1), 'a');
    assert.equal(moveSelection(ids, null, -1), 'c');
  });
  test('moves one row and stops at the ends instead of wrapping', () => {
    assert.equal(moveSelection(ids, 'a', 1), 'b');
    assert.equal(moveSelection(ids, 'c', 1), 'c');
    assert.equal(moveSelection(ids, 'a', -1), 'a');
  });
  test('a selection filtered out of the list starts over; an empty list selects nothing', () => {
    assert.equal(moveSelection(ids, 'gone', 1), 'a');
    assert.equal(moveSelection([], 'a', 1), null);
  });
});

describe('windowProgress (M54)', () => {
  const start = Date.parse('2026-12-06T10:00:00.000Z');

  test('a clock through the five-hour window, from start and reset', () => {
    const w = windowProgress(
      { windowStartedAt: new Date(start).toISOString(), windowResetAt: new Date(start + WINDOW_MS).toISOString() },
      start + 3 * 60 * 60 * 1000,
    );
    assert.ok(w);
    assert.equal(w.frac, 0.6);
    assert.equal(hm(w.elapsedMs), '3:00');
  });

  test('no reset time: the window ends five hours after it opened', () => {
    const w = windowProgress({ windowStartedAt: new Date(start).toISOString(), windowResetAt: null }, start + 60_000);
    assert.equal(w?.resetAt, new Date(start + WINDOW_MS).toISOString());
  });

  test('no window, or one already past its reset, shows nothing', () => {
    assert.equal(windowProgress(null, start), null);
    assert.equal(windowProgress({ windowStartedAt: null, windowResetAt: null }, start), null);
    assert.equal(
      windowProgress({ windowStartedAt: new Date(start).toISOString(), windowResetAt: null }, start + WINDOW_MS + 1),
      null,
    );
  });

  test('gauge, hm and clock format', () => {
    assert.equal(gauge(0.5, 8), '████░░░░');
    assert.equal(gauge(2, 4), '████');
    assert.equal(gauge(-1, 4), '░░░░');
    assert.equal(hm(61 * 60_000), '1:01');
    assert.match(clock('2026-12-06T10:05:00.000Z'), /^\d{2}:\d{2}$/);
  });
});
