import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M17: a run whose reviewer still asks for changes must not report success.
 *
 * The pipeline used to end with an unconditional `status: 'completed'`. The
 * rework pass gets one attempt at a 반려; if the verdict is still negative
 * after it, everything had run — so the queue said 다 됐어요 for work the tech
 * lead rejected. Eight tasks overnight, three of them rejected, and nothing on
 * screen distinguishing them. This is the assertion that keeps that honest.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-verdict-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
// Big enough that the small-diff auto-approve doesn't skip the review session.
process.env.AITEAM_TEST_BIG_DIFF = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-verdict-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

test('팀장이 끝까지 수정을 요구하면 "완료"가 아니라 "봐주세요"로 끝난다', async () => {
  // 가짜 테크리드가 매번 조건부 승인을 낸다 → 재작업 1회로도 안 풀린다.
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '반려 판정 테스트', preset, tokenBudget: 200_000 });

  const result = await runPipeline({
    runId: run.id,
    task: '반려 판정 테스트',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  assert.equal(result.status, 'completed', '단계는 전부 돌았으므로 실패는 아니다');
  assert.equal(result.verdict, 'rejected', '판정이 승인이 아니면 그렇다고 말해야 한다');

  // 왜 봐야 하는지가 남아야 아침에 판단할 수 있다.
  const stored = getRun(run.id)!;
  assert.match(stored.lastPauseReason ?? '', /팀장/, '무엇이 걸렸는지 이유가 남아야 한다');

  delete process.env.AITEAM_TEST_REJECT_STAGE;
});

test('승인이면 평소대로 완료로 끝난다', async () => {
  delete process.env.AITEAM_TEST_REJECT_STAGE;
  const workspacePath = initWorkspace();
  const run = createRun({ task: '정상 승인 테스트', preset, tokenBudget: 200_000 });

  const result = await runPipeline({
    runId: run.id,
    task: '정상 승인 테스트',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  assert.equal(result.status, 'completed');
  assert.notEqual(result.verdict, 'rejected', '멀쩡한 작업을 검토 대상으로 만들면 안 된다');
  assert.equal(getRun(run.id)!.lastPauseReason, null, '완료된 작업에 이유가 남으면 안 된다');
});
