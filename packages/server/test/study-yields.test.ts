import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * The one rule idle-time study must never break: real work comes first.
 *
 * Studying spends from the same account-wide rate-limit window the queue
 * needs, so a loop that ran alongside tasks would quietly make every overnight
 * batch slower — the opposite of the point. STUDY_INTERVAL_HOURS=0 here means
 * "study at every opportunity", which makes the absence of studying while the
 * queue is busy a real result rather than a timing accident.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-study-yield-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_TREND_TEXT = '1';
// Off by default since M60.
process.env.AITEAM_STUDY = '1';
// Long enough per stage that the queue is demonstrably still busy while the
// assertions below run.
process.env.AITEAM_TEST_STAGE_DELAY_MS = '300';
process.env.STUDY_INTERVAL_HOURS = '0';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-study-yield-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { insertTask, listTasks } = await import('../src/db/tasks.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { listAllTrends } = await import('../src/owner/trends.js');

test('큐에 일이 남아 있는 동안에는 공부하지 않는다 (일이 항상 우선)', async () => {
  const ws = initWorkspace();
  for (let i = 0; i < 4; i++) {
    insertTask({
      id: randomUUID(),
      prompt: `작업 ${i}`,
      preset: 'build-fix',
      workspacePath: ws,
    });
  }

  startScheduler();

  try {
    // Watch while the queue drains. Any trend written in this window means a
    // study ran alongside real work.
    const deadline = Date.now() + 12_000;
    let sawBusy = false;
    while (Date.now() < deadline) {
      const tasks = listTasks();
      const busy = tasks.some((t) => t.status === 'pending' || t.status === 'running');
      if (busy) {
        sawBusy = true;
        assert.equal(
          listAllTrends().length,
          0,
          '큐가 아직 도는 중인데 공부가 끼어들었다 — 같은 사용량 창을 나눠 쓰게 된다',
        );
      } else if (sawBusy) {
        break; // drained
      }
      await sleep(50);
    }
    assert.ok(sawBusy, '작업이 실제로 큐에서 돌아야 이 테스트가 의미가 있다');

    // ...and once nothing is left, the team does pick up studying.
    const idleDeadline = Date.now() + 12_000;
    while (Date.now() < idleDeadline && listAllTrends().length === 0) {
      await sleep(100);
    }
    assert.ok(
      listAllTrends().length > 0,
      '큐가 빈 뒤에는 공부를 시작해야 한다 (놀지 않고 최신화하는 것이 목적)',
    );
  } finally {
    stopSchedulerForTests();
  }
});
