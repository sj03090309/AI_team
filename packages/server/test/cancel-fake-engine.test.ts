import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Must be set before importing claude-agent.js, which reads it at call time
// (not import time) — set here anyway to keep the intent visible up top.
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

const { runAgentStage } = await import('../src/engine/claude-agent.js');
const { cancelRun } = await import('../src/engine/cancellation.js');

const baseParams = {
  stage: 'backend',
  systemPrompt: 'system',
  promptText: 'do the thing',
  modelId: 'claude-sonnet-4-6',
  cwd: mkdtempSync(join(tmpdir(), 'aiteam-cancel-fake-')),
  maxTurns: 5,
};

test('취소되지 않은 runId는 평소대로 성공한다 (기준선)', async () => {
  const result = await runAgentStage({ ...baseParams, runId: 'fake-run-normal' });
  assert.equal(result.cancelled, false);
  assert.equal(result.isError, false);
});

test('스테이지 시작 전에 취소된 runId는 즉시 취소 결과를 반환한다', async () => {
  cancelRun('fake-run-precancelled');
  const result = await runAgentStage({ ...baseParams, runId: 'fake-run-precancelled' });

  assert.equal(result.cancelled, true);
  assert.equal(result.isError, true, '취소도 파이프라인 입장에서는 정상 성공이 아니다');
  assert.equal(result.usage.inputTokens, 0, '토큰을 쓰지 않고 즉시 멈춰야 한다');
  assert.match(result.errorDetail ?? '', /cancelled/i);
});

test('취소되지 않은 다른 runId는 같은 프로세스 안에서도 서로 영향을 주지 않는다', async () => {
  cancelRun('fake-run-a');
  const a = await runAgentStage({ ...baseParams, runId: 'fake-run-a' });
  const b = await runAgentStage({ ...baseParams, runId: 'fake-run-b' });

  assert.equal(a.cancelled, true);
  assert.equal(b.cancelled, false, '한 run의 취소가 다른 run에 새어나가면 안 된다');
});
