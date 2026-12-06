import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { computeAchievements, textBar } from '../src/components/achievementsModel';
import { makeTask } from './helpers';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

describe('computeAchievements (M55)', () => {
  test('counts only what the list backs up', () => {
    const tasks = [
      makeTask({ status: 'completed', workspacePath: '/p/a', runId: 'r1', updatedAt: ago(1) }),
      makeTask({ status: 'completed', workspacePath: '/p/a', runId: 'r2', updatedAt: ago(10) }),
      makeTask({ status: 'completed', workspacePath: '/p/b', runId: 'r3', updatedAt: ago(7) }),
      makeTask({ status: 'completed', workspacePath: '/p/b', updatedAt: ago(30) }),
      makeTask({ status: 'running', workspacePath: '/p/a', runId: 'r4' }),
      makeTask({ status: 'failed', workspacePath: '/p/a' }),
    ];
    const runs = {
      r1: { prMergedAt: '2026-12-01T00:00:00.000Z' },
      r2: { prMergedAt: null },
      r3: { prMergedAt: '2026-11-01T00:00:00.000Z' },
      r4: { prMergedAt: '2026-12-02T00:00:00.000Z' },
    };
    const s = computeAchievements(tasks, runs, NOW);
    assert.equal(s.finished, 4);
    assert.equal(s.prMerged, 2);
    assert.equal(s.last7Days, 2);
    assert.deepEqual(s.byFolder.map((f) => [f.name, f.count]), [['a', 2], ['b', 2]]);
  });

  test('no tasks is all zeros and an empty folder list', () => {
    assert.deepEqual(computeAchievements([], {}, NOW), { finished: 0, prMerged: 0, last7Days: 0, byFolder: [] });
  });

  test('top five folders, most first, ties by name', () => {
    const tasks = [
      ...['g', 'f', 'e', 'd', 'c', 'b'].map((n) => makeTask({ status: 'completed', workspacePath: `/p/${n}` })),
      makeTask({ status: 'completed', workspacePath: '/p/z' }),
      makeTask({ status: 'completed', workspacePath: '/p/z' }),
    ];
    const s = computeAchievements(tasks, {}, NOW);
    assert.deepEqual(s.byFolder.map((f) => f.name), ['z', 'b', 'c', 'd', 'e']);
    assert.equal(s.byFolder[0].path, '/p/z');
  });

  test('textBar scales to the biggest and always shows at least one cell for a real count', () => {
    assert.equal(textBar(6, 6, 6), '██████');
    assert.equal(textBar(3, 6, 6), '███░░░');
    assert.equal(textBar(1, 100, 6), '█░░░░░');
    assert.equal(textBar(0, 6, 4), '░░░░');
  });
});
