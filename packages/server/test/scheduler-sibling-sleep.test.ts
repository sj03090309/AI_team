import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initWorkspace, useTestDb, waitFor } from './helpers.js';

/**
 * A run that stops because a SIBLING already put the engine to sleep has no
 * resetsAt of its own. The scheduler used to read that as a new failure and
 * overwrite the sibling's wake time with a 1m/5m backoff. The sleep already in
 * place — when to wake, and whose it is — has to stay as it was.
 */

useTestDb('aiteam-sched-sibling-', { fakeEngine: true });
process.env.AITEAM_TEST_STAGE_DELAY_MS = '300';
process.env.AITEAM_HEALTH_CHECK = '0';
process.env.AITEAM_STUDY = '';

const { insertTask, getTask } = await import('../src/db/tasks.js');
const { getQuotaState, updateQuotaState } = await import('../src/db/quota.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');

test('형제 작업 때문에 같이 쉬는 작업은 깨는 시각과 그 주인을 덮어쓰지 않는다', async () => {
  const task = insertTask({
    id: randomUUID(),
    prompt: '뒤 작업',
    preset: 'build-fix',
    workspacePath: initWorkspace(),
    engine: 'claude',
  });

  startScheduler();
  try {
    await waitFor(() => getTask(task.id)?.status === 'running', '작업 시작');
    // The sibling hits the limit while this task is mid-stage.
    const sleepUntil = new Date(Date.now() + 4_000).toISOString();
    updateQuotaState(
      { sleeping: true, sleepUntil, activeRunId: 'sibling-run', activeTaskId: 'sibling-task', consecutiveFailures: 0 },
      'claude',
    );
    await waitFor(() => getTask(task.id)?.status === 'paused', '같이 멈춤');

    const q = getQuotaState('claude');
    assert.equal(q.sleepUntil, sleepUntil, '앞 작업이 정한 깨는 시각이 그대로여야 한다');
    assert.equal(q.activeRunId, 'sibling-run');
    assert.equal(q.activeTaskId, 'sibling-task');
    assert.equal(q.consecutiveFailures, 0, '새 실패로 세지 않는다');

    await waitFor(() => getTask(task.id)?.status === 'completed', '깨는 시각에 이어서 끝냄');
  } finally {
    stopSchedulerForTests();
  }
});
