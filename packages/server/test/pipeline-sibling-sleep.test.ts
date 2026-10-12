import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M12: Claude Pro/Max rate limits are account-wide, not per-workspace. If a
 * SIBLING run (different runId) already marked quota_state 'sleeping', this
 * run must stop at its very first stage boundary WITHOUT spending anything —
 * continuing would burn tokens against a window already known to be
 * exhausted. See the quotaNow.sleeping check near the top of the stage loop
 * in orchestrator/pipeline.ts.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-sibling-sleep-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-sibling-sleep-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { updateQuotaState } = await import('../src/db/quota.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

test('다른 run이 이미 sleeping을 걸어두면, 이 run은 첫 스테이지에서 토큰을 쓰지 않고 즉시 paused로 멈춘다', async () => {
  const workspacePath = initWorkspace();
  const run = createRun({ task: '형제 run이 이미 잠든 상태', preset, tokenBudget: 200_000 });

  updateQuotaState({
    sleeping: true,
    sleepUntil: new Date(Date.now() + 60_000).toISOString(),
    activeRunId: 'some-other-run-id',
    activeTaskId: 'some-other-task-id',
  });

  try {
    const result = await runPipeline({
      runId: run.id,
      task: '형제 run이 이미 잠든 상태',
      preset,
      workspacePath,
      onEvent: () => {},
    });

    assert.equal(result.status, 'paused');
    assert.match(result.reason ?? '', /사용량 한도|rate limit/i);

    const stored = getRun(run.id)!;
    assert.equal(stored.status, 'paused');
    assert.match(stored.lastPauseReason ?? '', /사용량 한도|rate limit/i);

    // The first stage is 'pm' and would write pm.txt on any real invocation —
    // its absence proves runAgentStage was never called at all.
    assert.ok(
      !existsSync(join(workspacePath, 'pm.txt')),
      '형제 run 때문에 멈췄다면 첫 스테이지조차 실행되면 안 된다 (토큰 0 소비)',
    );
  } finally {
    updateQuotaState({ sleeping: false, sleepUntil: null, activeRunId: null, activeTaskId: null });
  }
});

test('sleeping을 건 것이 바로 자기 자신의 run이면 막지 않는다 (재개 경계 조건)', async () => {
  const workspacePath = initWorkspace();
  const run = createRun({ task: '자기 자신이 건 sleep', preset, tokenBudget: 200_000 });

  updateQuotaState({
    sleeping: true,
    sleepUntil: new Date(Date.now() + 60_000).toISOString(),
    activeRunId: run.id,
    activeTaskId: 'irrelevant',
  });

  try {
    const result = await runPipeline({
      runId: run.id,
      task: '자기 자신이 건 sleep',
      preset,
      workspacePath,
      onEvent: () => {},
    });

    // Own-run sleep must not self-block — the stage actually runs (and, with
    // the fake engine's normal usage, the whole run completes).
    assert.notEqual(result.status, 'paused');
    assert.ok(
      existsSync(join(workspacePath, 'pm.txt')),
      '자기 자신이 건 sleep이면 첫 스테이지가 정상적으로 실행돼야 한다',
    );
  } finally {
    updateQuotaState({ sleeping: false, sleepUntil: null, activeRunId: null, activeTaskId: null });
  }
});
