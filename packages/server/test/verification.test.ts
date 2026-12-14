import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactType, RunVerification, TestGateRecord, TestGateStatus, TestGateVerdict } from '@aiteam/shared';
import { git, initWorkspace, useTestDb, waitFor } from './helpers.js';

/**
 * M62 검증 안 된 결과가 완료로 나가지 않기: what the server writes down about a
 * finished run, when it says 확인해 주세요 instead of 완료, and that 다시 시도
 * then runs the stage that was at fault. Pure judgement first, then the whole
 * pipeline on the fake engine with real git and real shell "tests".
 */

const dir = useTestDb('aiteam-verification-', { fakeEngine: true });
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';

// 진짜 알림은 띄우지 않는다: PATH 맨 앞의 가짜 osascript가 받은 내용을 파일에 적는다.
const notifications = join(dir, 'notifications.log');
mkdirSync(join(dir, 'bin'));
writeFileSync(join(dir, 'bin', 'osascript'), `#!/bin/sh\nprintf '%s\\n' "$2" >> "${notifications}"\n`);
chmodSync(join(dir, 'bin', 'osascript'), 0o755);
process.env.PATH = `${join(dir, 'bin')}:${process.env.PATH}`;
delete process.env.AITEAM_DESKTOP_NOTIFICATIONS;
const notified = () => (existsSync(notifications) ? readFileSync(notifications, 'utf8') : '');

const { buildVerification, INSTALL_HINT } = await import('../src/orchestrator/verification.js');
const { createRun, runPipeline, publishRun } = await import('../src/orchestrator/pipeline.js');
const { grantOwnerRetry, OWNER_FIX_HEADING } = await import('../src/orchestrator/rework.js');
const { rollbackRunToStage } = await import('../src/orchestrator/run-stages.js');
const { getRun } = await import('../src/db/runs.js');
const { getTask, insertTask, updateTask } = await import('../src/db/tasks.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { getVerification } = await import('../src/db/verification.js');
const { saveWorkspaceSettings } = await import('../src/db/workspace-settings.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { composePipeline, composeSolo } = await import('../src/presets/compose.js');
const { EMPTY_WORKSPACE_SETTINGS } = await import('@aiteam/shared');
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

type Input = Parameters<typeof buildVerification>[0];
type Preset = ReturnType<typeof composeSolo>;

const led = resolvePreset('feature-dev')!;
const smallLed = resolvePreset('build-fix')!;
const solo = composeSolo('backend', 'small');
const soloSecured = composePipeline('backend', 'small', true);
const qaNoLead: Preset = {
  name: 'qa-no-lead',
  stages: led.stages
    .filter((s) => s.produces === 'diff' || s.produces === 'test-result')
    .map((s) => ({ ...s, consumes: s.consumes.filter((t) => t !== 'plan') })),
};

// Built at run time so no secret-looking literal sits in this file.
const FAKE_KEY = `AKIA${'Q7KD2RV9TXLP4WC8'}`;

// --- the judgement (pure) ----------------------------------------------------------

function gateState(verdict: TestGateVerdict | null, status: TestGateStatus = 'passed'): NonNullable<Input['gate']>['tests'] {
  const record: TestGateRecord = {
    id: 1,
    kind: 'check',
    command: 'npm test',
    source: 'package.json',
    status,
    exitCode: status === 'passed' ? 0 : 1,
    durationMs: 1,
    outputTail: '',
    headSha: 'abc',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  return { baseline: { ...record, kind: 'baseline' }, latest: record, verdict, checks: 1, flaky: false, brokeBefore: false };
}

const passed = () => ({ tests: gateState('passed'), typecheck: gateState(null) });

const code = (summary = '만들었어요', extra: object = {}) => ({
  type: 'diff' as ArtifactType,
  producedBy: 'backend',
  payload: { summary, filesChanged: ['a.js'], ...extra },
});
const made = (type: ArtifactType, summary: string) => ({ type, producedBy: type, payload: { summary } });
const approve = () => made('review', '판정: 승인\n좋아요');

function judge(over: Partial<Input>): NonNullable<ReturnType<typeof buildVerification>> {
  const out = buildVerification({
    runId: 'r',
    stages: led.stages,
    artifacts: [code(), approve()],
    gate: passed(),
    changes: { checked: true, filesChanged: ['a.js'], findings: [] },
    secretInHistory: false,
    isolated: false,
    ...over,
  });
  assert.ok(out);
  return out;
}

const itemOf = (r: RunVerification, key: string) => r.items.find((i) => i.key === key);
const kinds = (v: { problems: Array<{ kind: string }> }) => v.problems.map((p) => p.kind);
const finding = (kind: 'secret' | 'test-removed' | 'new-dependency', file: string) => ({
  checked: true,
  filesChanged: [file],
  findings: [{ kind, file, detail: `${file} 파일 이야기` }],
});

test('코드를 만들지 않는 작업에는 검증 기록이 없다', () => {
  const stages = led.stages.filter((s) => s.produces === 'plan');
  assert.equal(
    buildVerification({ runId: 'r', stages, artifacts: [], gate: null, changes: { checked: true, filesChanged: [], findings: [] }, secretInHistory: false, isolated: false }),
    null,
  );
});

test('테스트를 통과하고 걸리는 것이 없으면 verified', () => {
  const v = judge({});
  assert.equal(v.record.level, 'verified');
  assert.equal(v.reason, '');
  assert.equal(v.notice, null);
  assert.deepEqual(v.retry, []);
  assert.equal(itemOf(v.record, 'tests')?.status, 'ok');
  assert.equal(itemOf(v.record, 'typecheck'), undefined, '타입 검사가 없는 폴더에는 말하지 않는다');
});

test('테스트로 확인하지 못했으면 unverified — 막지는 않는다', () => {
  const cases: Array<Input['gate']> = [null];
  for (const verdict of ['already-broken', 'unknown-baseline', 'not-run', 'none', null] as const) {
    cases.push({ tests: gateState(verdict, 'failed'), typecheck: gateState(null) });
  }
  for (const gate of cases) {
    const v = judge({ gate });
    assert.equal(v.record.level, 'unverified', String(gate?.tests.verdict));
    assert.deepEqual(v.problems, []);
  }
});

test('따로 작업 공간에서 테스트를 못 돌리면 준비 명령을 안내한다', () => {
  const gate = { tests: gateState('not-run', 'error'), typecheck: gateState(null) };
  assert.ok(itemOf(judge({ gate, isolated: true }).record, 'tests')!.text.includes(INSTALL_HINT));
  assert.ok(!itemOf(judge({ gate, isolated: false }).record, 'tests')!.text.includes(INSTALL_HINT));
});

test('테스트·타입 검사가 깨지면 needs-review, 문구는 실제로 깨진 것을 말한다', () => {
  const tests = judge({ gate: { tests: gateState('regressed', 'failed'), typecheck: gateState(null) } });
  assert.equal(tests.record.level, 'needs-review');
  assert.match(tests.notice!, /테스트가 통과하지 않아요/);

  const typed = judge({ gate: { tests: gateState('passed'), typecheck: gateState('regressed', 'failed') } });
  assert.equal(typed.record.level, 'needs-review');
  assert.match(typed.notice!, /타입 검사/);
  assert.doesNotMatch(typed.notice!, /테스트/);
  assert.equal(itemOf(typed.record, 'typecheck')?.status, 'fail');
});

test('팀장 판정: 수정 요구와 읽지 못함은 둘 다 needs-review', () => {
  const changes = judge({ artifacts: [code(), made('review', '판정: 조건부 승인\nx를 고치세요')] });
  assert.match(changes.reason, /^팀장이 수정을 요구했어요 — /);
  assert.deepEqual(changes.retry, [], '재작업 흐름이 따로 처리한다');

  const unknown = judge({ artifacts: [code(), made('review', '살펴봤습니다.')] });
  assert.equal(unknown.record.level, 'needs-review');
  assert.match(unknown.reason, /팀장 판정을 읽지 못했어요/);
  assert.deepEqual(unknown.retry, ['review']);
});

test('QA 실패는 그 뒤 팀장이 실제로 승인해야 넘어간다', () => {
  const failed = made('test-result', 'QA 판정: 실패\n버튼이 안 눌려요');
  const autoReview = made('review', '자동 승인 — 바뀐 줄이 적어요');

  const skipped = judge({ artifacts: [code(), failed, autoReview] });
  assert.deepEqual(kinds(skipped), ['qa']);
  assert.deepEqual(skipped.retry, ['review']);

  assert.deepEqual(kinds(judge({ artifacts: [code(), approve(), failed] })), ['qa'], '실패보다 먼저 한 승인은 소용없다');

  const looked = judge({ artifacts: [code(), failed, approve()] });
  assert.equal(looked.record.level, 'verified');
  assert.equal(itemOf(looked.record, 'qa')?.status, 'warn');

  const unread = judge({ artifacts: [code(), made('test-result', '돌려봤어요'), approve()] });
  assert.equal(unread.record.level, 'verified');
  assert.equal(itemOf(unread.record, 'qa')?.status, 'warn');

  const auto = judge({ artifacts: [code(), made('test-result', '자동 통과 — 작아요'), approve()] });
  assert.equal(itemOf(auto.record, 'qa')?.status, 'skipped');
});

test('보안 담당의 지적은 팀장 승인이 없으면 막고, "이상 없음"은 막지 않는다', () => {
  const flagged = made('security-review', '보완 필요 — 토큰 검사가 없어요');
  const alone = judge({ stages: soloSecured.stages, artifacts: [code(), flagged] });
  assert.deepEqual(kinds(alone), ['security']);
  assert.deepEqual(alone.retry, ['fix', 'security-review']);

  assert.equal(judge({ artifacts: [code(), flagged, approve()] }).record.level, 'verified');

  const clean = made('security-review', '보안 이상 없음\n치명적 지적은 없습니다');
  assert.equal(judge({ stages: soloSecured.stages, artifacts: [code(), clean] }).record.level, 'verified');
});

test('팀장 없는 구성: 턴 제한과 바뀐 파일 0은 needs-review', () => {
  const limit = judge({ stages: solo.stages, artifacts: [code('하다 말았어요', { turnLimit: true })] });
  assert.deepEqual(kinds(limit), ['turn-limit']);
  assert.deepEqual(limit.retry, ['fix']);

  const nothing = judge({ stages: solo.stages, artifacts: [code('안 고쳤어요', { filesChanged: [] })] });
  assert.deepEqual(kinds(nothing), ['no-change']);
  assert.deepEqual(nothing.retry, ['fix']);

  // 팀장이 있으면 팀장이 본다: 경고만.
  const reviewed = judge({ artifacts: [code('안 고쳤어요', { filesChanged: [] }), approve()] });
  assert.equal(reviewed.record.level, 'verified');
  assert.equal(itemOf(reviewed.record, 'changes')?.status, 'warn');
});

test('막힘은 같은 담당의 최신 보고로 따진다', () => {
  const stuck = code('만들다 말았어요\n막힘: 키가 없어요');
  const open = judge({ stages: solo.stages, artifacts: [stuck] });
  assert.deepEqual(kinds(open), ['blocked']);
  assert.match(open.reason, /막힘: 키가 없어요/);

  const solved = judge({ stages: solo.stages, artifacts: [stuck, { ...code('마저 했어요'), type: 'rework' }] });
  assert.equal(solved.record.level, 'verified');

  assert.equal(judge({ artifacts: [stuck, approve()] }).record.level, 'verified');
});

test('테스트 약화는 실제 팀장 승인이 있어야 하고, 비밀값은 무조건 막는다', () => {
  const weak = finding('test-removed', 'a.test.js');
  const auto = made('review', '자동 승인 — 작아요');
  assert.deepEqual(kinds(judge({ changes: weak, artifacts: [code(), auto] })), ['integrity']);
  const approved = judge({ changes: weak });
  assert.equal(approved.record.level, 'verified');
  assert.equal(itemOf(approved.record, 'integrity')?.status, 'warn');

  const secret = judge({
    changes: finding('secret', 'config.js'),
    gate: { tests: gateState('regressed', 'failed'), typecheck: gateState(null) },
  });
  assert.deepEqual(kinds(secret), ['secret', 'tests'], '비밀값이 가장 먼저');
  assert.match(secret.notice!, /비밀값/);
  assert.equal(itemOf(secret.record, 'secrets')?.status, 'fail');
  assert.deepEqual(secret.retry, ['fix', 'review']);
});

test('경고만 남기는 것: 새 라이브러리, 검사 못 함, 기록에만 남은 비밀값', () => {
  const library = judge({ changes: finding('new-dependency', 'package.json') });
  assert.equal(library.record.level, 'verified');
  assert.equal(itemOf(library.record, 'dependencies')?.status, 'warn');

  const unchecked = judge({ changes: { checked: false, filesChanged: [], findings: [] } });
  assert.equal(itemOf(unchecked.record, 'integrity')?.status, 'warn');

  const history = judge({ secretInHistory: true });
  assert.equal(history.record.level, 'verified');
  assert.equal(itemOf(history.record, 'secrets')?.status, 'warn');
});

// --- the pipeline ------------------------------------------------------------------

const TOUCHED = [
  'AITEAM_TEST_BIG_DIFF',
  'AITEAM_TEST_NO_VERDICT_STAGE',
  'AITEAM_TEST_QA_FAIL',
  'AITEAM_TEST_BLOCKED_STAGE',
  'AITEAM_TEST_NOOP_STAGE',
  'AITEAM_TEST_TURN_LIMIT_STAGE',
  'AITEAM_TEST_STAGE_REPORT',
  'AITEAM_TEST_STAGE_FILES',
];

/** Sets exactly these fake-engine switches, clearing whatever the last step set. */
function fake(env: Record<string, string> = {}): void {
  for (const name of TOUCHED) delete process.env[name];
  Object.assign(process.env, env);
}

const stageFiles = (stage: string, files: Record<string, string | null>) => ({
  AITEAM_TEST_STAGE_FILES: JSON.stringify({ [stage]: files }),
});

function start(preset: Preset, workspacePath = initWorkspace()) {
  const run = createRun({ task: '검증 테스트', preset, tokenBudget: 400_000 });
  const go = () => runPipeline({ runId: run.id, task: '검증 테스트', preset, workspacePath, onEvent: () => {} });
  return { run, go, workspacePath };
}

const made_ = (runId: string, type: ArtifactType) => listArtifactsByRun(runId).filter((a) => a.type === type).length;

async function served(runId: string): Promise<RunVerification | null> {
  const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}/verification` });
  assert.equal(res.statusCode, 200);
  return (res.json() as { verification: RunVerification | null }).verification;
}

test('팀장 판정을 읽지 못하면 봐주세요, 다시 시도하면 팀장이 다시 본다', async () => {
  fake({ AITEAM_TEST_NO_VERDICT_STAGE: 'techlead', AITEAM_TEST_BIG_DIFF: '1' });
  const { run, go } = start(smallLed);
  const first = await go();
  assert.equal(first.verdict, 'rejected');
  assert.equal(first.level, 'needs-review');
  assert.match(getRun(run.id)!.lastPauseReason!, /팀장 판정을 읽지 못했어요/);
  assert.equal((await served(run.id))?.level, 'needs-review');

  assert.deepEqual(grantOwnerRetry(run.id), ['review']);
  fake({ AITEAM_TEST_BIG_DIFF: '1' });
  const second = await go();
  assert.equal(made_(run.id, 'review'), 2, '팀장이 다시 돌았다');
  assert.equal(made_(run.id, 'diff'), 1, '끝난 단계는 다시 돌지 않는다');
  assert.equal(second.verdict, 'approved');
  assert.equal(second.level, 'unverified', '테스트가 없는 폴더');
  assert.equal(getRun(run.id)!.lastPauseReason, null);
  assert.deepEqual(grantOwnerRetry(run.id), [], '해결된 뒤에는 열어 줄 것이 없다');
});

test('QA가 실패라고 하면, 건너뛸 만한 변경이어도 팀장이 본다', async () => {
  // 29줄: QA는 돌고(25줄 초과), 테스트가 통과한 팀장 확인은 평소라면 생략하는 크기(40줄 이하).
  fake({ AITEAM_TEST_QA_FAIL: '1', ...stageFiles('backend', { 'feature.js': '// 줄\n'.repeat(28) }) });
  const workspacePath = initWorkspace();
  saveWorkspaceSettings(workspacePath, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'true' });
  const { run, go } = start(led, workspacePath);
  const result = await go();
  const review = listArtifactsByRun(run.id).find((a) => a.type === 'review')!;
  assert.doesNotMatch((review.payload as { summary: string }).summary, /^자동/);
  assert.equal(result.verdict, 'approved');
  assert.equal(itemOf((await served(run.id))!, 'qa')?.status, 'warn');
});

test('팀장 없이 QA가 실패하면 봐주세요, 다시 시도하면 담당과 QA가 다시 돈다', async () => {
  fake({ AITEAM_TEST_QA_FAIL: '1', AITEAM_TEST_BIG_DIFF: '1' });
  const { run, go } = start(qaNoLead);
  assert.equal((await go()).verdict, 'rejected');
  assert.match(getRun(run.id)!.lastPauseReason!, /QA/);

  assert.deepEqual(grantOwnerRetry(run.id), ['fix', 'test-result']);
  fake({ AITEAM_TEST_BIG_DIFF: '1' });
  const second = await go();
  assert.equal(made_(run.id, 'rework'), 1);
  assert.equal(made_(run.id, 'test-result'), 2);
  assert.equal(second.verdict, 'approved');
});

test('막힘 보고는 봐주세요, 다시 시도하면 담당이 그 이유를 받고 다시 한다', async () => {
  // 긴 보고의 끝에 있는 막힘 줄도 잘리지 않는다.
  fake({ AITEAM_TEST_STAGE_REPORT: JSON.stringify({ backend: `${'설명 '.repeat(3000)}\n막힘: 결제 키가 없어요` }) });
  const { run, go } = start(solo);
  assert.equal((await go()).verdict, 'rejected');
  assert.match(getRun(run.id)!.lastPauseReason!, /막힘: 결제 키가 없어요/);

  assert.deepEqual(grantOwnerRetry(run.id), ['fix']);
  fake();
  writeFileSync(promptLog, '');
  const second = await go();
  assert.equal(made_(run.id, 'rework'), 1);
  const prompts = readFileSync(promptLog, 'utf8');
  assert.ok(prompts.includes(OWNER_FIX_HEADING));
  assert.ok(prompts.includes('결제 키가 없어요'));
  assert.equal(second.verdict, 'approved');
});

test('바뀐 파일이 없거나 턴 제한에 걸리면 봐주세요, 다시 시도하면 담당이 다시 돈다', async () => {
  for (const [env, words] of [
    [{ AITEAM_TEST_NOOP_STAGE: 'backend' }, /바뀐 파일이 하나도 없어요/],
    [{ AITEAM_TEST_TURN_LIMIT_STAGE: 'backend' }, /턴\(차례\) 제한/],
  ] as const) {
    fake({ ...env });
    const { run, go } = start(solo);
    assert.equal((await go()).verdict, 'rejected');
    assert.match(getRun(run.id)!.lastPauseReason!, words);

    assert.deepEqual(grantOwnerRetry(run.id), ['fix']);
    fake();
    const second = await go();
    assert.equal(made_(run.id, 'rework'), 1);
    assert.equal(second.verdict, 'approved', String(words));
  }
});

test('보안 지적은 봐주세요, 다시 시도하면 담당과 보안 담당이 다시 돈다', async () => {
  fake({ AITEAM_TEST_BIG_DIFF: '1', AITEAM_TEST_STAGE_REPORT: JSON.stringify({ security: '보완 필요 — 토큰 검사가 없어요' }) });
  const { run, go } = start(soloSecured);
  assert.equal((await go()).verdict, 'rejected');
  assert.match(getRun(run.id)!.lastPauseReason!, /보안/);

  assert.deepEqual(grantOwnerRetry(run.id), ['fix', 'security-review']);
  fake({ AITEAM_TEST_BIG_DIFF: '1', AITEAM_TEST_STAGE_REPORT: JSON.stringify({ security: '보안 이상 없음' }) });
  const second = await go();
  assert.equal(made_(run.id, 'rework'), 1);
  assert.equal(made_(run.id, 'security-review'), 2);
  assert.equal(second.verdict, 'approved');
});

const SUM_TEST = "const test = require('node:test');\ntest('더하기', () => {});\ntest('빼기', () => {});\n";

test('테스트를 지우면 팀장 없이는 봐주세요, 팀장이 있으면 작아도 보게 한다', async () => {
  fake(stageFiles('backend', { 'sum.test.js': null }));
  const alone = start(solo, initWorkspace({ 'sum.test.js': SUM_TEST }));
  assert.equal((await alone.go()).verdict, 'rejected');
  assert.match(getRun(alone.run.id)!.lastPauseReason!, /테스트를 지우거나 약하게/);
  assert.equal(itemOf((await served(alone.run.id))!, 'integrity')?.status, 'fail');

  fake(stageFiles('devops', { 'sum.test.js': null }));
  writeFileSync(promptLog, '');
  const team = start(smallLed, initWorkspace({ 'sum.test.js': SUM_TEST }));
  assert.equal((await team.go()).verdict, 'approved');
  assert.match(readFileSync(promptLog, 'utf8'), /sum\.test\.js/);
  const review = listArtifactsByRun(team.run.id).find((a) => a.type === 'review')!;
  assert.doesNotMatch((review.payload as { summary: string }).summary, /^자동/);
  assert.equal(itemOf((await served(team.run.id))!, 'integrity')?.status, 'warn');
});

test('비밀값: 봐주세요 → 다시 시도로 지워도 커밋 기록에 남아 GitHub에는 올리지 않는다', async () => {
  fake(stageFiles('backend', { 'config.js': `module.exports = { key: '${FAKE_KEY}' };\n` }));
  const workspacePath = initWorkspace();
  // GitHub에는 첫 커밋까지만 있다.
  git(workspacePath, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const bare = mkdtempSync(join(tmpdir(), 'aiteam-verification-remote-'));
  git(bare, 'init', '-q', '--bare', '.');
  const { run, go } = start(solo, workspacePath);
  assert.equal((await go()).verdict, 'rejected');
  assert.match(getRun(run.id)!.lastPauseReason!, /비밀값/);
  assert.ok(!getRun(run.id)!.lastPauseReason!.includes(FAKE_KEY), '값 자체는 옮겨 적지 않는다');
  assert.ok(!JSON.stringify(getVerification(run.id)).includes(FAKE_KEY));

  // 원격을 붙인다 — 혹시 밀어 올려도 이 컴퓨터의 빈 저장소로만 간다.
  git(workspacePath, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git');
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${bare}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://x-access-token:dummy-token-for-tests@github.com/owner/repo.git';
  try {
    // '이대로 괜찮아요'로 받아들여도 올리지 않고 이유를 말한다.
    const task = insertTask({ id: randomUUID(), prompt: '비밀값', preset: 'auto', workspacePath });
    updateTask(task.id, { status: 'needs-review', runId: run.id });
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/accept` });
    assert.equal(res.statusCode, 200);
    assert.match((res.json() as { publishError: string }).publishError, /비밀값.*올리지 않았어요/);

    assert.deepEqual(grantOwnerRetry(run.id), ['fix']);
    fake(stageFiles('backend', { 'config.js': 'module.exports = {};\n' }));
    const second = await go();
    assert.equal(second.verdict, 'approved');
    assert.equal(itemOf((await served(run.id))!, 'secrets')?.status, 'warn');

    await assert.rejects(publishRun({ runId: run.id, task: '비밀값', workspacePath, reviewText: '' }), /비밀값/);

    // 같은 폴더의 다음 작업도 그 커밋을 함께 올리게 되므로 막는다.
    fake();
    const next = start(solo, workspacePath);
    assert.equal((await next.go()).verdict, 'approved');
    assert.equal(itemOf((await served(next.run.id))!, 'secrets')?.status, 'warn');
    await assert.rejects(publishRun({ runId: next.run.id, task: '다음 작업', workspacePath, reviewText: '' }), /비밀값/);
    assert.equal(git(bare, 'for-each-ref'), '', '원격에 아무것도 올라가지 않았다');
  } finally {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  }
});

test('타입 검사만 깨지면 타입 검사라고 말하고, 다시 시도는 고치기를 한 번 더 연다', async () => {
  fake();
  // 타입 검사 명령은 설정이 아니라 package.json의 typecheck 스크립트에서 찾는다.
  const workspacePath = initWorkspace({
    'package.json': JSON.stringify({ scripts: { typecheck: 'test ! -f backend.txt' } }),
  });
  saveWorkspaceSettings(workspacePath, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'true' });
  const { run, go } = start(solo, workspacePath);
  const first = await go();
  assert.equal(first.verdict, 'rejected');
  assert.match(first.notice!, /타입 검사/);
  assert.doesNotMatch(first.notice!, /테스트/);
  assert.deepEqual(grantOwnerRetry(run.id), ['test-fix']);
});

test('서버 테스트가 통과하면 verified, 되돌리면 낡은 기록은 지운다', async () => {
  fake({ AITEAM_TEST_BIG_DIFF: '1' });
  const workspacePath = initWorkspace();
  saveWorkspaceSettings(workspacePath, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'true' });
  // 주인이 원래 갖고 있던 커밋 안 한 파일은 이번 작업의 변경이 아니다.
  writeFileSync(join(workspacePath, 'owner.env'), `KEY=${FAKE_KEY}\n`);
  const { run, go } = start(smallLed, workspacePath);
  const result = await go();
  assert.equal(result.level, 'verified');
  // 이번 변경의 실패('fail')는 아니지만, origin을 모르는 폴더에서는 baseline 커밋째 올라가므로 알려는 준다.
  assert.equal(itemOf((await served(run.id))!, 'secrets')?.status, 'warn');
  assert.equal((await served(run.id))?.headline, '서버가 테스트를 직접 돌려서 통과했어요');

  // 되돌리기는 작업(task)의 폴더에서 한다.
  const task = insertTask({ id: randomUUID(), prompt: '검증 테스트', preset: 'build-fix', workspacePath });
  updateTask(task.id, { status: 'completed', runId: run.id });
  const rolled = rollbackRunToStage(run.id, 'pm');
  assert.ok(rolled.ok, JSON.stringify(rolled));
  assert.equal(await served(run.id), null);
});

test('코드를 만들지 않은 실행의 기록은 null, 없는 실행은 404', async () => {
  fake();
  const planOnly: Preset = { name: 'plan-only', stages: led.stages.filter((s) => s.produces === 'plan') };
  const { run, go } = start(planOnly);
  const result = await go();
  assert.equal(result.level, undefined);
  assert.equal(await served(run.id), null);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/nope/verification' })).statusCode, 404);
});

// 마지막에 둔다: 스케줄러를 켜면 큐를 스스로 돌린다.
test('알림은 실제 사유를 말하고, 화면의 다시 시도로도 팀장이 다시 본다', { skip: platform() !== 'darwin' }, async () => {
  fake({ AITEAM_TEST_NO_VERDICT_STAGE: 'techlead', AITEAM_TEST_BIG_DIFF: '1' });
  const task = insertTask({ id: randomUUID(), prompt: '알림 확인', preset: 'build-fix', workspacePath: initWorkspace() });
  startScheduler();
  try {
    await waitFor(() => getTask(task.id)!.status === 'needs-review', '봐주세요로 끝남');
    await waitFor(() => notified().includes('다 했지만 팀장 판정을 읽지 못했어요'), '사유에 맞는 알림');

    fake({ AITEAM_TEST_BIG_DIFF: '1' });
    const res = await app.inject({ method: 'POST', url: `/api/tasks/${task.id}/retry` });
    assert.equal(res.statusCode, 200, res.body);
    await waitFor(() => getTask(task.id)!.status === 'completed', '다시 시도 뒤 완료');
    await waitFor(() => notified().includes('일을 다 끝냈어요 ✅ (테스트로는 확인 못 했어요)'), '확인 못 한 완료 알림');
    assert.equal(made_(getTask(task.id)!.runId!, 'review'), 2);
  } finally {
    stopSchedulerForTests();
  }
});
