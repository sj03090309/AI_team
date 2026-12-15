import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initWorkspace, useTestDb } from './helpers.js';

/**
 * 'allowed_warning' means the request went through and the window is filling
 * up. It used to count as hitting the limit, so finished work was paused.
 */

useTestDb('aiteam-limit-warning-', { fakeEngine: true });

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { askAssistant } = await import('../src/assistant/index.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

test('한도 경고를 받은 단계는 멈추지 않고 끝까지 간다', async () => {
  process.env.AITEAM_TEST_WARN_STAGE = 'pm';
  try {
    const run = createRun({ task: '경고만 받은 작업', preset, tokenBudget: 200_000 });
    const result = await runPipeline({
      runId: run.id,
      task: '경고만 받은 작업',
      preset,
      workspacePath: initWorkspace(),
      onEvent: () => {},
    });
    assert.equal(result.status, 'completed');
  } finally {
    delete process.env.AITEAM_TEST_WARN_STAGE;
  }
});

test('비서는 한도 경고를 받아도 답을 그대로 돌려준다', async () => {
  process.env.AITEAM_TEST_WARN_STAGE = 'assistant';
  process.env.AITEAM_TEST_ASSISTANT_TEXT = '지금은 한가해요';
  try {
    const reply = await askAssistant('지금 상황 어때?', []);
    assert.equal(reply.offline, false);
    assert.equal(reply.text, '지금은 한가해요');
  } finally {
    delete process.env.AITEAM_TEST_WARN_STAGE;
    delete process.env.AITEAM_TEST_ASSISTANT_TEXT;
  }
});
