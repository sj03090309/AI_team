import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * tokenBudget used to be pure decoration — stored, shown on the dashboard,
 * never checked against tokensUsed. This exercises the real enforcement path
 * end to end through orchestrator/pipeline.ts (not just a unit function),
 * using the fake engine so no tokens are actually spent.
 *
 * Env vars (DB_PATH, CLAUDE_CODE_OAUTH_TOKEN, AITEAM_TEST_FAKE_ENGINE) must be
 * set before the dynamic import below — config.js reads them at import time
 * and throws if the token is missing. The token value is never used for a
 * real call: AITEAM_TEST_FAKE_ENGINE=1 means runAgentStage never reaches the
 * SDK at all.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-budget-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-budget-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

test('첫 스테이지에서 예산의 5배를 쓰면 즉시 멈추고 이유를 남긴다', async () => {
  process.env.AITEAM_TEST_HUGE_USAGE_STAGE = 'pm';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '예산 초과 테스트', preset, tokenBudget: 1000 });

  const result = await runPipeline({
    runId: run.id,
    task: '예산 초과 테스트',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  assert.equal(result.status, 'failed', '5배 초과는 재시도 대상이 아니라 실제로 멈춰야 한다');

  // failRun() (a pre-existing helper, not new to this change) doesn't put
  // `reason` on the in-memory RunPipelineResult it returns — only the scheduler's
  // authError branch builds its own return object with one. The field the UI
  // actually reads is `runs.last_pause_reason`, persisted by failRun itself, so
  // that's what's checked here rather than the transient result.reason.
  const stored = getRun(run.id)!;
  assert.equal(stored.status, 'failed');
  assert.ok(stored.tokensUsed > 5000, `실제로 토큰을 많이 썼어야 한다 (실제 ${stored.tokensUsed})`);
  assert.match(
    stored.lastPauseReason ?? '',
    /pm/i,
    '어느 단계에서 멈췄는지 lastPauseReason에 남아야 한다',
  );
  assert.match(stored.lastPauseReason ?? '', /예산|budget/i, '왜 멈췄는지도 남아야 한다');

  delete process.env.AITEAM_TEST_HUGE_USAGE_STAGE;
});

test('마지막 단계가 아니라 폭주한 단계를 지목한다', async () => {
  // 실제로 겪은 오진: 주식 대시보드 작업이 보안 검토에서 죽으면서
  // `Stage "security" used 1,506,573 tokens` 라고 남겼다. 원장을 보니 보안
  // 단계가 쓴 건 553k였고 1,506,573은 실행 전체 누적이었다 — 앞선 단계들이
  // 953k를 이미 쌓아둔 상태에서 마지막에 실행됐다는 이유로 지목된 것이다.
  process.env.AITEAM_TEST_HUGE_USAGE_STAGE = 'devops';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '뒤쪽 단계 폭주', preset, tokenBudget: 1000 });

  await runPipeline({
    runId: run.id,
    task: '뒤쪽 단계 폭주',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  const reason = getRun(run.id)!.lastPauseReason ?? '';
  assert.match(reason, /devops/i, '실제로 폭주한 단계가 지목돼야 한다');
  // 메시지의 첫 숫자는 그 단계가 혼자 쓴 양이어야 한다 — 누적을 적으면
  // 멀쩡한 단계가 몇 배를 쓴 것처럼 읽힌다.
  const [, blamed] = reason.match(/혼자 ([\d,]+) 토큰/) ?? [];
  assert.ok(blamed, `단계 사용량이 메시지에 있어야 한다 (실제: ${reason})`);
  assert.ok(
    Number(blamed.replace(/,/g, '')) <= getRun(run.id)!.tokensUsed,
    '단계 사용량이 실행 누적보다 클 수는 없다',
  );

  delete process.env.AITEAM_TEST_HUGE_USAGE_STAGE;
});

test('여러 단계가 쌓여 예산의 5배를 넘어도, 각 단계가 멀쩡하면 멈추지 않는다', async () => {
  // 이게 오진의 원인이었다. 7단계짜리 큰 작업은 단계마다 정상적으로 일해도
  // 누적이 예산의 5배를 쉽게 넘는다. 폭주 감지가 누적을 보면, 큰 작업은
  // "단계가 많다"는 이유만으로 실패한다.
  process.env.AITEAM_TEST_EVERY_STAGE_USAGE = '2000'; // 단계당 2k
  const workspacePath = initWorkspace();
  // 예산 500 → 5배 선은 2500. 단계 하나(2k)는 안 넘지만 누적(4k+)은 넘는다.
  const run = createRun({ task: '단계가 많은 정상 작업', preset, tokenBudget: 500 });

  const result = await runPipeline({
    runId: run.id,
    task: '단계가 많은 정상 작업',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  const stored = getRun(run.id)!;
  assert.ok(
    stored.tokensUsed > 500 * 5,
    `누적은 5배를 넘겨야 이 테스트가 의미가 있다 (실제 ${stored.tokensUsed})`,
  );
  assert.ok(
    !/갇힌|likely stuck/i.test(stored.lastPauseReason ?? ''),
    `단계마다 멀쩡한데 폭주로 몰면 안 된다 (실제: ${stored.lastPauseReason})`,
  );
  assert.notEqual(result.status, 'failed', '단계가 많다는 이유로 실패하면 안 된다');

  delete process.env.AITEAM_TEST_EVERY_STAGE_USAGE;
});

test('예산 안에서 끝나면 건드리지 않는다 (평소처럼 완료)', async () => {
  // No AITEAM_TEST_HUGE_USAGE_STAGE this time — every stage uses the normal
  // ~2-token fake usage, nowhere close to 5x a real budget.
  const workspacePath = initWorkspace();
  const run = createRun({ task: '정상 예산 테스트', preset, tokenBudget: 200_000 });

  const result = await runPipeline({
    runId: run.id,
    task: '정상 예산 테스트',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  const stored = getRun(run.id)!;
  assert.ok(
    !/예산|budget/i.test(stored.lastPauseReason ?? ''),
    '예산 안에서 끝난 작업을 예산 초과로 잘못 멈추면 안 된다',
  );
  assert.notEqual(result.status, 'failed', '정상 범위의 예산 사용은 실패로 이어지면 안 된다');
});
