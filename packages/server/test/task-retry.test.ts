import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M13: POST /api/tasks/:id/retry. Before it, a failed task could only be
 * re-run by retyping the prompt as a brand-new task — which also threw away
 * every stage that had already succeeded.
 *
 * Exercised through the real route handler via fastify's inject() (no port, no
 * network). Env must be set before importing anything that pulls in config.js,
 * which reads it at import time.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-retry-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-retry-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');
const { getRun, updateRunStatus, updateRunUsage } = await import('../src/db/runs.js');
const { createRun } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const preset = resolvePreset('build-fix')!;

test('실패한 작업을 다시 시도하면 멈춘 지점부터 이어서 하도록 큐에 들어간다', async () => {
  const workspacePath = initWorkspace();
  const task = insertTask({
    id: randomUUID(),
    prompt: '재시도 테스트',
    preset: 'build-fix',
    workspacePath,
  });
  const run = createRun({ task: '재시도 테스트', preset, tokenBudget: 200_000 });
  updateTask(task.id, { runId: run.id, status: 'failed' });
  updateRunStatus(run.id, 'failed');

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().resumedRunId, run.id, '기존 실행을 이어받아야 한다');

  const after = getTask(task.id)!;
  // 'paused' + a surviving runId is exactly the shape the scheduler treats as
  // a resume (scheduler/runTask), which is what makes runPipeline skip the
  // stages that already produced artifacts.
  assert.equal(after.status, 'paused');
  assert.equal(after.runId, run.id, 'runId가 유지돼야 끝난 단계를 건너뛴다');
  assert.equal(getRun(run.id)!.status, 'paused');
});

test('예산 초과로 멈춘 실행은 다시 시도할 때 예산을 더 받는다 (즉시 재실패 방지)', async () => {
  const workspacePath = initWorkspace();
  const task = insertTask({
    id: randomUUID(),
    prompt: '예산 초과 재시도',
    preset: 'build-fix',
    workspacePath,
  });
  const run = createRun({ task: '예산 초과 재시도', preset, tokenBudget: 1000 });
  // What the runaway-budget guard leaves behind: way past the cap.
  updateRunUsage(run.id, 60_000, 0);
  updateTask(task.id, { runId: run.id, status: 'failed' });
  updateRunStatus(run.id, 'failed');

  await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });

  const after = getRun(run.id)!;
  assert.ok(
    after.tokenBudget > after.tokensUsed,
    `예산이 이미 쓴 양보다 커야 재개하자마자 다시 멈추지 않는다 (예산 ${after.tokenBudget}, 사용 ${after.tokensUsed})`,
  );
  assert.equal(after.tokensUsed, 60_000, '실제로 쓴 양을 지워서 회계를 왜곡하면 안 된다');
});

test('취소한 작업도 다시 시도할 수 있다', async () => {
  const workspacePath = initWorkspace();
  const task = insertTask({
    id: randomUUID(),
    prompt: '취소 후 재시도',
    preset: 'build-fix',
    workspacePath,
  });
  updateTask(task.id, { status: 'cancelled' });

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
  assert.equal(res.statusCode, 200);
  assert.equal(getTask(task.id)!.status, 'paused');
});

test('아직 끝나지 않았거나 이미 완료된 작업은 다시 시도 대상이 아니다', async () => {
  const workspacePath = initWorkspace();
  const mk = (status: 'completed' | 'running' | 'pending') => {
    const t = insertTask({
      id: randomUUID(),
      prompt: `상태 ${status}`,
      preset: 'build-fix',
      workspacePath,
    });
    updateTask(t.id, { status });
    return t.id;
  };

  for (const status of ['completed', 'running', 'pending'] as const) {
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${mk(status)}/retry` });
    assert.equal(res.statusCode, 400, `${status} 상태는 거절돼야 한다`);
  }
});

test('정리', async () => {
  await app.close();
});
