import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M47: idle study stops when nobody is using the queue.
 *
 * It spends the same usage window as the owner's own Claude Code sessions, and
 * one real install studied four times a day through two months with no new
 * task — every one of those sessions for a "next task" that never came.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-study-dormant-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_TREND_TEXT = '1';
// Off by default since M60.
process.env.AITEAM_STUDY = '1';
process.env.AITEAM_HEALTH_CHECK = '0';
process.env.STUDY_INTERVAL_HOURS = '0';
process.env.STUDY_DORMANT_DAYS = '7';

const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { getDb } = await import('../src/db/index.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { listAllTrends } = await import('../src/owner/trends.js');

const ws = mkdtempSync(join(tmpdir(), 'aiteam-study-dormant-ws-'));

test('맡긴 일이 하나도 없으면 공부하지 않는다', async () => {
  startScheduler();
  try {
    await sleep(800);
    assert.equal(listAllTrends().length, 0);
  } finally {
    stopSchedulerForTests();
  }
});

test('마지막으로 일을 맡긴 지 오래됐으면 공부하지 않는다', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '옛날 일', preset: 'build-fix', workspacePath: ws });
  updateTask(task.id, { status: 'completed' });
  getDb()
    .prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString(), task.id);

  startScheduler();
  try {
    await sleep(800);
    assert.equal(listAllTrends().length, 0, '아무도 안 쓰는 동안 사용량 창을 쓰면 안 된다');
  } finally {
    stopSchedulerForTests();
  }
});

test('최근에 일을 맡겼으면 쉬는 동안 공부한다', async () => {
  const task = insertTask({ id: randomUUID(), prompt: '요즘 일', preset: 'build-fix', workspacePath: ws });
  updateTask(task.id, { status: 'completed' });

  startScheduler();
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && listAllTrends().length === 0) await sleep(100);
    assert.ok(listAllTrends().length > 0);
  } finally {
    stopSchedulerForTests();
  }
});
