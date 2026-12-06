import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M59 사용량 양보, the scheduler's side: in the owner's hours, past their
 * threshold, the queue does not pick up Claude tasks — Codex tasks (a
 * different account) carry on — and turning the setting off lets the queue
 * move again on the next tick.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-usage-sched-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_STUDY = '0';
process.env.AITEAM_HEALTH_CHECK = '0';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-usage-sched-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { insertTask, getTask } = await import('../src/db/tasks.js');
const { saveUsageReading } = await import('../src/db/quota.js');
const { saveUsageYieldSettings } = await import('../src/db/usage-yield.js');
const { usageGateHeldEngines } = await import('../src/scheduler/usage-gate.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

test('양보 중에는 Claude 작업을 새로 시작하지 않고, Codex 작업은 그대로 하며, 끄면 다시 시작한다', async () => {
  const now = new Date();
  const hours = {
    enabled: true,
    thresholdPct: 60,
    ranges: [
      {
        days: [0, 1, 2, 3, 4, 5, 6],
        start: hhmm(new Date(now.getTime() - 60 * 60_000)),
        end: hhmm(new Date(now.getTime() + 60 * 60_000)),
      },
    ],
  };
  saveUsageYieldSettings(hours);
  saveUsageReading({
    utilizationPct: 75,
    windowType: 'five_hour',
    resetsAt: new Date(now.getTime() + 2 * 60 * 60_000).toISOString(),
    seenAt: now.toISOString(),
  });
  assert.deepEqual(usageGateHeldEngines(), ['claude']);

  const claudeTask = insertTask({ id: randomUUID(), prompt: '클로드 작업', preset: 'build-fix', workspacePath: initWorkspace(), engine: 'claude' });
  const codexTask = insertTask({ id: randomUUID(), prompt: '코덱스 작업', preset: 'build-fix', workspacePath: initWorkspace(), engine: 'codex' });

  startScheduler();
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && getTask(codexTask.id)?.status !== 'completed') await sleep(50);
    assert.equal(getTask(codexTask.id)?.status, 'completed', 'Codex는 다른 계정이라 양보와 상관없이 끝까지 한다');
    assert.equal(getTask(claudeTask.id)?.status, 'pending', '양보 중에는 Claude 작업을 시작하지 않는다');

    saveUsageYieldSettings({ ...hours, enabled: false });
    assert.deepEqual(usageGateHeldEngines(), []);
    // The idle tick runs every five seconds.
    const after = Date.now() + 12_000;
    while (Date.now() < after && getTask(claudeTask.id)?.status !== 'completed') await sleep(100);
    assert.equal(getTask(claudeTask.id)?.status, 'completed', '양보를 끄면 다음 틱에 시작해서 끝낸다');
  } finally {
    stopSchedulerForTests();
  }
});
