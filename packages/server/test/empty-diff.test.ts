import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M48: a run whose engineer changed nothing.
 *
 * Seen live: asked to fix something an earlier task had already fixed, the
 * team correctly found nothing to do — and then the security engineer spent
 * ~163k tokens reviewing an empty diff, and the run opened a PR that was an
 * exact copy of an earlier one still waiting to be merged.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-empty-diff-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_NOOP_STAGE = 'backend';

const { createRun, runPipeline, runChangedFiles } = await import('../src/orchestrator/pipeline.js');
const { composePipeline, planTask } = await import('../src/presets/compose.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-empty-diff-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const PROMPT =
  'gh repo sync 블록 제거 및 -u 플래그 추가\n\nhooks/session-end.js lines 228, 232-245. gh repo sync가 pull 방향이므로 제거하고, git push에 -u 추가해 upstream tracking 설정.';

test('바뀐 코드가 없으면 보안 점검은 건너뛰고, 팀장 확인은 그대로 한다', async () => {
  // M59: this exact request (file + line numbers) is now one engineer with no
  // security pass — the planner no longer reads "session" out of a file name
  // (see compose.test.ts). The pipeline behaviour under test needs a security
  // and a lead stage, so the team is spelled out here.
  assert.ok(!planTask(PROMPT).preset.stages.some((s) => s.produces === 'security-review'), '파일 이름만으로는 보안 담당이 붙지 않는다');
  const preset = composePipeline('backend', 'medium', true);
  assert.ok(preset.stages.some((s) => s.produces === 'security-review'));

  const run = createRun({ task: PROMPT, preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: PROMPT, preset, workspacePath: initWorkspace() });
  assert.equal(result.status, 'completed');

  const artifacts = listArtifactsByRun(run.id);
  const security = artifacts.find((a) => a.type === 'security-review');
  assert.match((security?.payload as { summary: string }).summary, /바뀐 코드가 없어/);
  const review = artifacts.find((a) => a.type === 'review');
  assert.match((review?.payload as { summary: string }).summary, /\[fake techlead\]/, '팀장은 실제로 확인한다');
});

test('바뀐 파일이 없는 실행은 PR 대상이 아니다', () => {
  const empty = new Map([['diff' as const, { payload: { filesChanged: [] as string[] } }]]);
  const changed = new Map([['diff' as const, { payload: { filesChanged: ['a.ts'] } }]]);
  const none = new Map();
  assert.equal(runChangedFiles(empty), false);
  assert.equal(runChangedFiles(changed), true);
  assert.equal(runChangedFiles(none), false);
});
