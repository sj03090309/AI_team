import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M59 놀 때 폴더 건강검진, through the real scheduler: with the queue empty it
 * checks one folder at a time, and work queued for the folder being checked
 * stops the check and runs first. Fake engine (zero tokens), real shell
 * commands as the folders' test suites.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-health-sched-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_STUDY = '0';
process.env.AITEAM_SCOUT = '';
// No quiet spell to wait out in a test, and the task below must not run the folder's 30-second suite itself.
process.env.HEALTH_CHECK_IDLE_MINUTES = '0';
process.env.AITEAM_TEST_GATE = '0';

const { config } = await import('../src/config.js');
const { getFolderHealth } = await import('../src/db/folder-health.js');
const { listBacklog } = await import('../src/db/backlog.js');
const { getTask, insertTask, updateTask } = await import('../src/db/tasks.js');
const { saveWorkspaceSettings } = await import('../src/db/workspace-settings.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { EMPTY_WORKSPACE_SETTINGS } = await import('@aiteam/shared');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

/** A folder the team has worked in, whose test suite is `sh test.sh`. */
function folder(name: string, script: string): string {
  const ws = join(mkdtempSync(join(tmpdir(), 'aiteam-health-sched-ws-')), name);
  mkdirSync(ws);
  writeFileSync(join(ws, 'test.sh'), script);
  git(ws, 'init', '-q', '.');
  git(ws, 'add', '-A');
  git(ws, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'sh test.sh' });
  const t = insertTask({ id: randomUUID(), prompt: '예전 작업', preset: 'build-fix', workspacePath: ws });
  updateTask(t.id, { status: 'completed' });
  return ws;
}

async function waitFor(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (ok()) return;
    await sleep(50);
  }
  assert.fail(`기다렸지만 안 됐어요: ${what}`);
}

test('AITEAM_HEALTH_CHECK=0(꺼짐)이면 큐가 비어도 검진하지 않는다', async () => {
  const marker = join(dir, 'off-ran');
  const ws = folder('off', `touch '${marker}'\n`);
  config.healthCheckEnabled = false;
  startScheduler();
  try {
    await sleep(1_000);
    assert.equal(existsSync(marker), false);
    assert.equal(getFolderHealth(ws), null);
  } finally {
    stopSchedulerForTests();
    config.healthCheckEnabled = true;
  }
});

test('큐가 비면 폴더를 하나씩 검진한다 — 통과는 적어만 두고, 깨진 건 제안으로 올린다', async () => {
  const good = folder('good', 'exit 0\n');
  const bad = folder('bad', 'echo "1 failed"\nexit 1\n');
  startScheduler();
  try {
    await waitFor('두 폴더 검진', () => getFolderHealth(good) != null && getFolderHealth(bad) != null, 20_000);
    assert.equal(getFolderHealth(good)!.status, 'passed');
    assert.equal(getFolderHealth(bad)!.status, 'broken');
    const items = listBacklog().filter((b) => b.source === 'health');
    assert.deepEqual(
      items.map((b) => [b.title, b.workspacePath]),
      [['bad 테스트가 깨졌어요', bad]],
    );
  } finally {
    stopSchedulerForTests();
  }
});

test('검진 중 그 폴더에 작업이 들어오면 검진을 멈추고 그 작업을 먼저 한다', async () => {
  const marker = join(dir, 'slow-started');
  const ws = folder('slow', `touch '${marker}'\nsleep 30\nexit 1\n`);
  startScheduler();
  try {
    await waitFor('느린 검진 시작', () => existsSync(marker));
    const started = Date.now();
    const task = insertTask({ id: randomUUID(), prompt: '버튼 색 바꾸기', preset: 'build-fix', workspacePath: ws });
    await waitFor('새 작업 완료', () => getTask(task.id)?.status === 'completed', 25_000);
    assert.ok(Date.now() - started < 25_000, '30초짜리 검진이 끝나길 기다리지 않아요');
    assert.equal(getFolderHealth(ws), null, '멈춘 검진은 기록하지 않아요');
    assert.equal(
      listBacklog().filter((b) => b.source === 'health' && b.workspacePath === ws).length,
      0,
      '멈춘 검진으로 제안을 올리지 않아요',
    );
  } finally {
    stopSchedulerForTests();
  }
});
