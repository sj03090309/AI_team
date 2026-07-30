import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M12: findActiveRun() used to gate the scheduler to exactly one run
 * system-wide, so a queue with tasks in two unrelated projects made progress
 * on only one of them at a time. This exercises the real scheduler (not a
 * unit of it) with two distinct workspaces plus a second task sharing one of
 * them, using the fake engine (zero tokens) with an artificial per-stage
 * delay (AITEAM_TEST_STAGE_DELAY_MS) so polling can actually observe overlap
 * instead of racing instantaneous fake calls.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-concurrency-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_STAGE_DELAY_MS = '250';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-concurrency-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { insertTask, listTasks } = await import('../src/db/tasks.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

test('서로 다른 워크스페이스 두 개는 동시에 진행되고, 같은 워크스페이스 안의 두 작업은 절대 겹치지 않는다', async () => {
  const wsA = initWorkspace();
  const wsB = initWorkspace();

  const taskA1 = insertTask({ id: randomUUID(), prompt: 'A1', preset: 'build-fix', workspacePath: wsA });
  const taskA2 = insertTask({ id: randomUUID(), prompt: 'A2', preset: 'build-fix', workspacePath: wsA });
  const taskB1 = insertTask({ id: randomUUID(), prompt: 'B1', preset: 'build-fix', workspacePath: wsB });

  startScheduler();

  try {
    let sawCrossWorkspaceOverlap = false;
    let sawSameWorkspaceOverlap = false;
    const deadline = Date.now() + 15_000;

    while (Date.now() < deadline) {
      const byId = new Map(listTasks().map((t) => [t.id, t]));
      const a1 = byId.get(taskA1.id)!;
      const a2 = byId.get(taskA2.id)!;
      const b1 = byId.get(taskB1.id)!;

      if (a1.status === 'running' && b1.status === 'running') sawCrossWorkspaceOverlap = true;
      if (a1.status === 'running' && a2.status === 'running') sawSameWorkspaceOverlap = true;

      if (a1.status === 'completed' && a2.status === 'completed' && b1.status === 'completed') break;
      await sleep(20);
    }

    const final = new Map(listTasks().map((t) => [t.id, t]));
    assert.equal(final.get(taskA1.id)!.status, 'completed', 'A1이 끝까지 완료돼야 한다');
    assert.equal(final.get(taskA2.id)!.status, 'completed', 'A2도 끝까지 완료돼야 한다');
    assert.equal(final.get(taskB1.id)!.status, 'completed', 'B1도 끝까지 완료돼야 한다');

    assert.ok(
      sawCrossWorkspaceOverlap,
      '서로 다른 워크스페이스(A1, B1)는 동시에 running 상태였던 순간이 있어야 한다 (M12의 핵심)',
    );
    assert.ok(
      !sawSameWorkspaceOverlap,
      '같은 워크스페이스의 두 작업(A1, A2)이 동시에 running이면 git commit 경합 위험 — 절대 겹치면 안 된다',
    );
  } finally {
    stopSchedulerForTests();
  }
});
