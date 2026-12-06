import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M60 돈 줄이기, end to end on the fake engine: which stages run on Opus, where
 * the CEO's verdict sits, and what the ledger remembers about each session.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-spend-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
// Big enough that the small-diff auto-approve doesn't skip the review sessions.
process.env.AITEAM_TEST_BIG_DIFF = '1';
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-spend-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { listLedgerByRun } = await import('../src/db/ledger.js');
const { composePipeline } = await import('../src/presets/compose.js');
const { config } = await import('../src/config.js');

test('무거운 작업이라도 Opus는 첫 구현만 — 반려 뒤 재작업은 Sonnet으로 (M60)', async () => {
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  try {
    const preset = composePipeline('backend', 'medium');
    const task = '인증 모듈 전체를 리팩터링해줘';
    const run = createRun({ task, preset, tokenBudget: 200_000 });
    await runPipeline({ runId: run.id, task, preset, workspacePath: initWorkspace(), engine: 'claude' });

    const rows = listLedgerByRun(run.id).map((r) => `${r.agent}:${r.model}`);
    const { opus, sonnet } = config.models;
    assert.deepEqual(rows, [
      `pm:${sonnet}`,
      `backend:${opus}`,
      `techlead:${sonnet}`,
      `backend:${sonnet}`,
      `techlead:${sonnet}`,
    ]);
  } finally {
    delete process.env.AITEAM_TEST_REJECT_STAGE;
  }
});
