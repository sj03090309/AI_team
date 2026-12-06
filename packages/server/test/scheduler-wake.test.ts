import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M60: an idle scheduler no longer looks every five seconds — it waits for a
 * change and otherwise looks once a minute. So everything here must happen in
 * well under that minute: a task queued while it idles, the work behind a
 * failure once the failure is removed, and a task held by a rate-limit sleep
 * the moment the sleep ends.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-sched-wake-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_HEALTH_CHECK = '0';
process.env.AITEAM_STUDY = '';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-sched-wake-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { insertTask, getTask, updateTask, deleteTask } = await import('../src/db/tasks.js');
const { updateQuotaState } = await import('../src/db/quota.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(20);
  }
  return check();
}

const started = (id: string) => getTask(id)?.status !== 'pending';

test('놀고 있을 때 넣은 작업은 다음 1분 점검을 기다리지 않고 바로 시작한다', async () => {
  startScheduler();
  try {
    await sleep(300); // the first tick has come and gone; the scheduler is idle
    const task = insertTask({ id: randomUUID(), prompt: '바로', preset: 'build-fix', workspacePath: initWorkspace() });
    assert.ok(await until(() => started(task.id), 3_000), '넣자마자 시작해야 한다');
    assert.ok(await until(() => getTask(task.id)?.status === 'completed', 15_000));
  } finally {
    stopSchedulerForTests();
  }
});

test('앞의 실패를 지우면 그 뒤에 막혀 있던 작업이 바로 시작한다', async () => {
  const ws = initWorkspace();
  const failed = insertTask({ id: randomUUID(), prompt: '실패한 일', preset: 'build-fix', workspacePath: ws });
  updateTask(failed.id, { status: 'failed' });
  const behind = insertTask({ id: randomUUID(), prompt: '뒤의 일', preset: 'build-fix', workspacePath: ws });

  startScheduler();
  try {
    await sleep(300);
    assert.equal(getTask(behind.id)?.status, 'pending', '실패 뒤의 작업은 막혀 있다');
    deleteTask(failed.id);
    assert.ok(await until(() => started(behind.id), 3_000), '막던 게 사라지면 바로 시작해야 한다');
    await until(() => getTask(behind.id)?.status === 'completed', 15_000);
  } finally {
    stopSchedulerForTests();
  }
});

test('사용량 한도로 자는 동안은 기다리고, 깰 시각이 되면 바로 시작한다', async () => {
  updateQuotaState({ sleeping: true, sleepUntil: new Date(Date.now() + 1_200).toISOString() }, 'claude');
  const task = insertTask({
    id: randomUUID(),
    prompt: '깨면 할 일',
    preset: 'build-fix',
    workspacePath: initWorkspace(),
    engine: 'claude',
  });

  startScheduler();
  try {
    await sleep(600);
    assert.equal(getTask(task.id)?.status, 'pending', '자는 동안은 시작하지 않는다');
    assert.ok(await until(() => started(task.id), 3_000), '깰 시각에 바로 시작해야 한다 (1분 뒤가 아니라)');
    await until(() => getTask(task.id)?.status === 'completed', 15_000);
  } finally {
    stopSchedulerForTests();
  }
});
