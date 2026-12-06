import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-codex-default-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { planTask } = await import('../src/presets/compose.js');
const { listLedgerByRun } = await import('../src/db/ledger.js');
const { getQuotaState } = await import('../src/db/quota.js');
const { insertTask, getTask } = await import('../src/db/tasks.js');

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), 'aiteam-codex-default-workspace-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: path });
  execFileSync('git', ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: path });
  return path;
}

test('Codex로 고른 실행은 Codex 사용량과 확인 가능한 모델 표시를 남긴다', async () => {
  const previousModel = process.env.CODEX_MODEL;
  try {
    for (const model of [undefined, 'test-codex-model']) {
      if (model === undefined) delete process.env.CODEX_MODEL;
      else process.env.CODEX_MODEL = model;
      const task = '버튼 색만 파란색으로';
      const preset = planTask(task).preset;
      assert.equal(preset.stages.length, 1);
      const run = createRun({ task, preset });
      const result = await runPipeline({ runId: run.id, task, preset, workspacePath: workspace(), engine: 'codex' });
      assert.equal(result.status, 'completed');
      const ledger = listLedgerByRun(run.id);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].model, model ?? 'codex-cli-default');
      assert.doesNotMatch(ledger[0].model, /claude/);
    }
    assert.ok(getQuotaState('codex').windowTokensUsed > 0);
    assert.equal(getQuotaState('claude').windowTokensUsed, 0);
  } finally {
    if (previousModel === undefined) delete process.env.CODEX_MODEL;
    else process.env.CODEX_MODEL = previousModel;
  }
});

test('고른 엔진은 그대로 두고, 안 고른 새 작업은 Claude다 (M59)', () => {
  const saved = insertTask({ id: 'saved-codex', prompt: '기존 예시', preset: 'auto', workspacePath: workspace(), engine: 'codex' });
  assert.equal(getTask(saved.id)?.engine, 'codex');
  const fresh = insertTask({ id: 'fresh-default', prompt: '새 예시', preset: 'auto', workspacePath: workspace() });
  assert.equal(fresh.engine, 'claude');
});
