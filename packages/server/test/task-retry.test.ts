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
const { getRun, insertRun, updateRunStatus, updateRunUsage } = await import('../src/db/runs.js');
const { insertArtifact, listArtifactsByRun } = await import('../src/db/artifacts.js');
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

test('팀장이 반려한 작업(봐주세요)도 다시 시도할 수 있다', async () => {
  // 실사용에서 걸린 버그: 화면에도 비서에도 "다시 시도" 버튼이 뜨는데 누르면
  // 서버가 400을 돌려줬다. 버튼은 있고 눌러도 아무 일이 없으니, 로그를 열기
  // 전까지는 프로그램이 그냥 멈춰 있는 것처럼 보였다.
  const workspacePath = initWorkspace();
  const task = insertTask({
    id: randomUUID(),
    prompt: '팀장이 반려한 작업',
    preset: 'build-fix',
    workspacePath,
  });
  updateTask(task.id, { status: 'needs-review' });

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
  assert.equal(res.statusCode, 200, `반려된 일이야말로 다시 시도의 대상이다 (${res.body})`);
  assert.equal(getTask(task.id)!.status, 'paused');
});

test('반려된 작업을 다시 시도하면 재작업 기회를 새로 받는다', async () => {
  // 세 번째로 같은 증상이 나왔다: 버튼은 200을 돌려주는데 아무 일도 안 일어난다.
  // 이번 원인은 재작업 1회 상한이었다. 그 상한은 파이프라인이 밤새 혼자
  // 리뷰↔수정을 왕복하는 걸 막으려는 것이지, 사람이 직접 누른 재시도를 막으려는
  // 게 아니다 — 그 클릭은 "더 써도 좋다"는 결정이고, 같은 라우트가 토큰 예산은
  // 이미 그렇게 새로 주고 있다.
  const workspacePath = initWorkspace();
  const run = insertRun({
    id: randomUUID(),
    task: '반려 후 재작업 소진',
    preset: 'build-fix',
    tokenBudget: 200_000,
    costBudgetUsd: 5,
  });
  const task = insertTask({
    id: randomUUID(),
    prompt: '반려 후 재작업 소진',
    preset: 'build-fix',
    workspacePath,
  });
  updateTask(task.id, { status: 'needs-review', runId: run.id });

  // 이미 재작업을 한 번 쓴 실행 — 이 상태에서 재개하면 전 단계가 건너뛰어진다.
  insertArtifact({
    id: randomUUID(),
    runId: run.id,
    type: 'rework',
    producedBy: 'backend',
    parentIds: [],
    payload: { summary: '이미 한 번 고쳤음' },
  });

  const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
  assert.equal(res.statusCode, 200);

  const left = listArtifactsByRun(run.id).filter((a) => a.type === 'rework');
  assert.equal(left.length, 0, '재작업 기록이 남아 있으면 재개해도 또 아무 일이 없다');
});

test('멈춘 작업의 재시도는 재작업 기록을 건드리지 않는다', async () => {
  // 상한을 푸는 건 "반려됐다"에 한정된다. 한도 소진이나 크래시로 멈춘 작업은
  // 리뷰 결과와 무관하므로, 멀쩡한 재작업 결과물을 지우면 그만큼 다시 태운다.
  const workspacePath = initWorkspace();
  const run = insertRun({
    id: randomUUID(),
    task: '실패 후 재시도',
    preset: 'build-fix',
    tokenBudget: 200_000,
    costBudgetUsd: 5,
  });
  const task = insertTask({
    id: randomUUID(),
    prompt: '실패 후 재시도',
    preset: 'build-fix',
    workspacePath,
  });
  updateTask(task.id, { status: 'failed', runId: run.id });
  insertArtifact({
    id: randomUUID(),
    runId: run.id,
    type: 'rework',
    producedBy: 'backend',
    parentIds: [],
    payload: { summary: '멀쩡한 재작업 결과' },
  });

  await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });

  const left = listArtifactsByRun(run.id).filter((a) => a.type === 'rework');
  assert.equal(left.length, 1, '실패한 작업의 재작업 결과물까지 버릴 이유는 없다');
});

test('재시도 가능 상태를 화면·비서·서버가 똑같이 본다', async () => {
  // 이 버그의 본체는 상태 하나가 아니라 **세 곳이 각자 답하고 있었다**는 것이다.
  // 제안만 하는 두 곳은 needs-review를 포함했고, 실제로 실행하는 한 곳만 빠져
  // 있었다. 목록이 갈라지면 언제든 같은 일이 다시 난다.
  const workspacePath = initWorkspace();
  const { validateActions } = await import('../src/assistant/index.js');

  for (const status of ['failed', 'cancelled', 'needs-review'] as const) {
    const t = insertTask({
      id: randomUUID(),
      prompt: `일치 확인 ${status}`,
      preset: 'build-fix',
      workspacePath,
    });
    updateTask(t.id, { status });

    // 비서: 제안이 버튼이 되는가
    const proposed = validateActions([
      { kind: 'retry', taskId: t.id, label: 'x', detail: '' },
    ]).length;
    assert.equal(proposed, 1, `비서는 ${status}를 재시도 가능으로 본다`);

    // 서버: 실제로 받아주는가
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/retry` });
    assert.equal(res.statusCode, 200, `서버도 ${status}를 받아줘야 한다 (${res.body})`);
  }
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
