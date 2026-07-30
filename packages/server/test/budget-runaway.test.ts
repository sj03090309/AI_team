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
