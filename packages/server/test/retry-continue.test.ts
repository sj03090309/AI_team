import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, initWorkspace, useTestDb } from './helpers.js';

/**
 * M61: 반려된 작업의 "다시 시도"는 이어서 한다.
 *
 * 실사용에서 걸린 것(2026-08, 두 작업, 세션 8번, $5.13): 다시 시도를 누를 때마다
 * 서버가 지난 재작업 결과물을 지우고 재작업을 처음부터 다시 돌렸다. 재검토가
 * 끊겨 끝나지 못한 실행은 아예 재검토를 건너뛰고 고치기 **전** 판정으로 `봐주세요`에
 * 돌아왔고, 그걸 다시 시도하면 멀쩡한 재작업을 또 버리고 또 돈을 냈다.
 *
 * 여기서는 가짜 엔진으로 끝까지 돌려서 확인한다:
 * - 끝난 단계(기획·구현·QA·첫 리뷰·CEO)는 다시 돌지 않는다 — 장부(ledger)에 새 줄이
 *   생기는 건 실제로 다시 돈 단계뿐이다.
 * - 지난 재작업 결과물(아티팩트와 git 커밋)은 남고, 다음 재작업은 그 위에서 이어 한다.
 * - 재작업은 끝났는데 재검토가 없으면, 다시 시도는 재검토만 돌린다.
 */

const dir = useTestDb('aiteam-retry-continue-', { fakeEngine: true });
// 작은 diff는 리뷰 세션을 아예 생략하므로, 리뷰가 실제로 돌게 크게 만든다.
process.env.AITEAM_TEST_BIG_DIFF = '1';
// 같은 엔지니어의 두 번째 손길(재작업)도 자기 diff를 갖게.
process.env.AITEAM_TEST_PASS_FILES = '1';
// 팀장은 늘 "조건부 승인 — 수정 후 병합" — 재작업과 다시 시도가 매번 필요하다.
process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');
const { getRun, updateRunStatus } = await import('../src/db/runs.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { listLedgerByRun } = await import('../src/db/ledger.js');
const { getDb } = await import('../src/db/index.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { featureDevPreset } = await import('../src/presets/feature-dev.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

// 기획 → 구현 → QA → 팀장 리뷰 → CEO. CEO는 재작업 뒤로 옮겨진다(keepDirectionLast).
const preset = {
  name: 'feature-dev',
  stages: [
    ...featureDevPreset.stages,
    { stage: 'ceo', consumes: ['review' as const], produces: 'direction' as const, permissionMode: 'plan' as const, maxTurns: 10 },
  ],
};

type DiffLike = { baseSha?: string; commitSha?: string; filesChanged?: string[]; patch?: string };

function newTask(prompt: string, workspacePath: string) {
  const task = insertTask({ id: randomUUID(), prompt, preset: 'feature-dev', workspacePath });
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  updateTask(task.id, { runId: run.id, status: 'running' });
  return { taskId: task.id, runId: run.id };
}

/** One scheduler turn: run the pipeline and file the task the way scheduler/runTask does. */
async function runTurn(taskId: string, runId: string, workspacePath: string, engine?: 'claude' | 'codex') {
  updateRunStatus(runId, 'running');
  updateTask(taskId, { status: 'running' });
  const result = await runPipeline({ runId, task: getTask(taskId)!.prompt, preset, workspacePath, engine, onEvent: () => {} });
  const status =
    result.status === 'paused'
      ? 'paused'
      : result.status !== 'completed'
        ? 'failed'
        : result.verdict === 'rejected'
          ? 'needs-review'
          : 'completed';
  updateTask(taskId, { status });
  return result;
}

async function retry(taskId: string) {
  const res = await app.inject({ method: 'POST', url: `/api/tasks/${taskId}/retry` });
  assert.equal(res.statusCode, 200, res.body);
}

const ledgerIds = (runId: string) => new Set(listLedgerByRun(runId).map((e) => e.id));
const newLedgerAgents = (runId: string, before: Set<string>) =>
  listLedgerByRun(runId)
    .filter((e) => !before.has(e.id))
    .map((e) => e.agent)
    .sort();
const ofType = (runId: string, type: string) => listArtifactsByRun(runId).filter((a) => a.type === type);

/** The run's spend adds up: its counter is the sum of its ledger rows, and every row's artifact still exists. */
function assertBooksBalance(runId: string): void {
  const ledger = listLedgerByRun(runId);
  const sum = ledger.reduce((n, e) => n + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens, 0);
  assert.equal(getRun(runId)!.tokensUsed, sum, '실행의 누적 토큰 = 장부 줄의 합');
  const ids = new Set(listArtifactsByRun(runId).map((a) => a.id));
  for (const e of ledger) {
    if (e.artifactId) assert.ok(ids.has(e.artifactId), `장부 줄(${e.agent})이 가리키는 결과물이 지워졌다 — 돈 주고 산 것을 버렸다`);
  }
}

test('반려 → 다시 시도: 끝난 단계는 그대로, 지난 재작업 위에서 한 번 더 고치고 재검토만 한다', async () => {
  const workspacePath = initWorkspace();
  const { taskId, runId } = newTask('반려 후 이어서 다시 시도', workspacePath);

  // 1회차: 리뷰 반려 → 재작업 1회 → 재검토도 반려 → 봐주세요.
  const first = await runTurn(taskId, runId, workspacePath);
  assert.equal(first.verdict, 'rejected');
  assert.equal(getTask(taskId)!.status, 'needs-review');
  const [rework1] = ofType(runId, 'rework');
  assert.ok(rework1, '1회차에 재작업이 돌았다');
  const rework1Diff = rework1.payload as DiffLike;
  assert.ok((rework1Diff.filesChanged ?? []).length > 0, '재작업이 실제로 코드를 바꿨다 (이 테스트의 전제)');
  const doneBefore = listArtifactsByRun(runId).filter((a) => a.type !== 'review' && a.type !== 'rework');
  const ledgerBefore = ledgerIds(runId);
  writeFileSync(promptLog, '');

  // 다시 시도 (실제 라우트).
  await retry(taskId);
  assert.ok(
    listArtifactsByRun(runId).some((a) => a.id === rework1.id),
    '다시 시도를 눌렀다고 지난 재작업 결과물을 지우면 안 된다',
  );

  const second = await runTurn(taskId, runId, workspacePath);
  assert.equal(second.status, 'completed');

  // 장부: 새로 생긴 줄은 재작업 1번(backend) + 재검토 1번(techlead)뿐.
  assert.deepEqual(
    newLedgerAgents(runId, ledgerBefore),
    ['backend', 'techlead'],
    '끝난 단계(기획·구현·QA·CEO)는 다시 돌면 안 된다 — 다시 돈 단계만 장부에 남는다',
  );

  // 끝난 단계의 결과물은 같은 것 그대로(새로 만들지 않았다).
  for (const a of doneBefore) {
    assert.deepEqual(
      ofType(runId, a.type).map((x) => x.id),
      [a.id],
      `${a.type}는 1회차 것 하나 그대로여야 한다`,
    );
  }

  // 지난 재작업은 남고, 두 번째 재작업은 그 위에서 자기 변경만 갖는다.
  const reworks = ofType(runId, 'rework');
  assert.equal(reworks.length, 2, '재작업은 지난 것 + 이번 것');
  assert.equal(reworks[0].id, rework1.id);
  assert.deepEqual(reworks[0].payload, rework1.payload, '지난 재작업의 diff는 그대로');
  const rework2Diff = reworks[1].payload as DiffLike;
  assert.ok((rework2Diff.filesChanged ?? []).length > 0, '두 번째 재작업도 실제로 고쳤다');
  for (const f of rework1Diff.filesChanged ?? []) {
    assert.ok(!(rework2Diff.filesChanged ?? []).includes(f), `같은 변경(${f})을 두 번 넣으면 안 된다`);
  }
  // 지난 재작업 커밋은 두 번째 재작업이 시작한 지점의 조상 — 그 위에 쌓였다.
  git(workspacePath, 'merge-base', '--is-ancestor', rework1Diff.commitSha!, rework2Diff.baseSha!);
  git(workspacePath, 'merge-base', '--is-ancestor', rework1Diff.commitSha!, 'HEAD');
  assert.equal(git(workspacePath, 'status', '--porcelain'), '', '작업 폴더는 깨끗해야 한다');

  // 두 번째 재작업은 처음부터가 아니라 "지난 재작업에 이어서"라고 들었다.
  const log = readFileSync(promptLog, 'utf-8');
  const backendPrompt = log.split('=== ').find((s) => s.startsWith('backend\n')) ?? '';
  assert.match(backendPrompt, /지난 재작업에 이어서/);
  assert.ok(backendPrompt.includes(rework1Diff.commitSha!.slice(0, 10)), '지난 재작업 커밋을 알려 준다');

  // 최종 판정은 두 번째 재작업 뒤에 쓰인 것.
  const reviews = ofType(runId, 'review');
  assert.ok(reviews.at(-1)!.createdAt >= reworks[1].createdAt);
  assertBooksBalance(runId);

  // 한 번 누르면 한 번만: 다시 누르지 않고 재개만 하면 더 돌지 않는다(밤새 핑퐁 방지).
  const ledgerAfter = ledgerIds(runId);
  await runTurn(taskId, runId, workspacePath);
  assert.deepEqual(newLedgerAgents(runId, ledgerAfter), [], '다시 시도 없이 재개하면 아무 단계도 다시 돌지 않는다');
  assert.equal(ofType(runId, 'rework').length, 2);
});

test('재작업은 끝났는데 재검토가 끊긴 실행: 다시 시도하면 재검토부터 — 재작업은 다시 안 한다', async () => {
  const workspacePath = initWorkspace();
  const { taskId, runId } = newTask('재검토가 끊긴 실행', workspacePath);
  await runTurn(taskId, runId, workspacePath);

  // 실제로 겪은 상태를 만든다: 재작업까지 끝나고 재검토 도중 멈춘 실행 — 재검토와
  // 그 뒤의 CEO는 결과물이 없고, 재검토 세션의 비용만 장부에 남았다(결과물 연결 없이).
  const reviews = ofType(runId, 'review');
  assert.equal(reviews.length, 2);
  const unfinished = [reviews[1].id, ...ofType(runId, 'direction').map((a) => a.id)];
  const db = getDb();
  for (const id of unfinished) {
    db.prepare('UPDATE ledger SET artifact_id = NULL WHERE artifact_id = ?').run(id);
    db.prepare('DELETE FROM artifacts WHERE id = ?').run(id);
  }
  updateRunStatus(runId, 'failed');
  updateTask(taskId, { status: 'failed' });
  const [rework] = ofType(runId, 'rework');
  const ledgerBefore = ledgerIds(runId);

  await retry(taskId);
  await runTurn(taskId, runId, workspacePath);

  assert.deepEqual(
    newLedgerAgents(runId, ledgerBefore),
    ['ceo', 'techlead'],
    '끝나지 않은 재검토와 CEO만 돈다 — 재작업(backend)을 다시 하면 안 된다',
  );
  assert.deepEqual(ofType(runId, 'rework').map((a) => a.id), [rework.id], '재작업은 그때 것 하나 그대로');
  const after = ofType(runId, 'review');
  assert.equal(after.length, 2, '재검토가 다시 생겼다');
  assert.ok(after[1].createdAt >= rework.createdAt, '최종 판정은 고친 뒤에 내려졌다');
  assertBooksBalance(runId);
});

test('다시 시도로 받은 재작업이 한도에 걸려 멈추면, 같은 대화를 이어 열어 그 재작업을 끝낸다', async () => {
  const workspacePath = initWorkspace();
  const { taskId, runId } = newTask('다시 시도 중 한도', workspacePath);
  await runTurn(taskId, runId, workspacePath, 'claude');
  assert.equal(getTask(taskId)!.status, 'needs-review');
  await retry(taskId);

  // 이번 재작업 첫 세션이 사용량 한도에 걸린다.
  process.env.AITEAM_TEST_RL_STAGE = 'backend';
  try {
    const ledgerBefore = ledgerIds(runId);
    const paused = await runTurn(taskId, runId, workspacePath, 'claude');
    assert.equal(paused.status, 'paused');
    assert.deepEqual(newLedgerAgents(runId, ledgerBefore), ['backend']);
    assert.equal(ofType(runId, 'rework').length, 1, '아직 두 번째 재작업은 끝나지 않았다');

    // 한도가 풀려 재개 — 오너가 다시 누르지 않아도, 받아 둔 한 번은 남아 있다.
    writeFileSync(promptLog, '');
    const mid = ledgerIds(runId);
    const resumed = await runTurn(taskId, runId, workspacePath, 'claude');
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(newLedgerAgents(runId, mid), ['backend', 'techlead'], '멈춘 재작업을 끝내고 재검토');
    assert.match(readFileSync(promptLog, 'utf-8'), /=== backend \(resumed /, '같은 Claude 대화를 이어 열었다');
    assert.equal(ofType(runId, 'rework').length, 2);
    assert.equal(git(workspacePath, 'status', '--porcelain'), '');
    assertBooksBalance(runId);
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
  }
});

test('테스트가 깨진 채 끝난 작업: 다시 시도는 테스트 고치기도 지우지 않고 한 번 더 준다', async () => {
  const { insertArtifact } = await import('../src/db/artifacts.js');
  const { insertTestGateRun } = await import('../src/db/test-gate.js');
  const { hasRetryPass } = await import('../src/db/run-stages.js');
  const gate = await import('../src/orchestrator/test-gate.js');

  const workspacePath = initWorkspace();
  const { taskId, runId } = newTask('테스트 고치기 후 다시 시도', workspacePath);
  const art = (type: 'diff' | 'test-fix' | 'review', payload: unknown) =>
    insertArtifact({ id: randomUUID(), runId, type, producedBy: 'backend', parentIds: [], payload });
  art('diff', { summary: '구현', filesChanged: ['a.ts'] });
  const fix = art('test-fix', { summary: '한 번 고쳤음', filesChanged: ['a.ts'] });
  art('review', { summary: '승인 — 좋아요' });
  const check = { command: 'npm test', source: null, exitCode: 0, durationMs: 1, outputTail: '', headSha: 'x' };
  insertTestGateRun(runId, { ...check, kind: 'baseline', status: 'passed' });
  insertTestGateRun(runId, { ...check, kind: 'check', status: 'failed', exitCode: 1 });
  updateTask(taskId, { status: 'needs-review' });

  await retry(taskId);
  assert.deepEqual(ofType(runId, 'test-fix').map((a) => a.id), [fix.id], '지난 테스트 고치기는 남는다');
  assert.equal(hasRetryPass(runId, 'test-fix'), true, '테스트 고치기를 한 번 더 할 기회');
  assert.equal(hasRetryPass(runId, 'rework'), false, '팀장은 승인했으니 재작업 기회는 열지 않는다');

  // 게이트는 그 기회를 쓰고, 새 고치기는 지난 것을 보고 그 옆에 새 결과물로 남는다.
  const stages = featureDevPreset.stages;
  const artifacts = new Map(listArtifactsByRun(runId).map((a) => [a.type, { payload: a.payload }]));
  assert.equal(gate.testFixUsed(stages, artifacts, true), false);
  assert.equal(gate.testFixUsed(stages, artifacts, false), true, '받은 기회가 없으면 상한은 그대로');
  const next = gate.buildTestFixStage(stages, stages.length, artifacts);
  assert.equal(next?.rerun, true);
  assert.ok(next?.consumes.includes('test-fix'));
});

test('정리', async () => {
  await app.close();
});
