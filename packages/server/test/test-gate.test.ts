import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DiffPayload, TestGateRecord, WorkspaceSettingsView } from '@aiteam/shared';
import { git, initWorkspace, useTestDb } from './helpers.js';

/**
 * M59 테스트 관문: the server runs the folder's tests itself — a baseline
 * before the team starts, a check after the code — and a task whose tests it
 * broke never ends as 완료. Pure parts first, then the real shell (cancel), the
 * routes, and the whole pipeline on the fake engine with real shell commands
 * as the "test suite".
 */

const dir = useTestDb('aiteam-gate-', { fakeEngine: true });
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;

const shared = await import('@aiteam/shared');
const gate = await import('../src/orchestrator/test-gate.js');
const { isServerSkipText } = await import('../src/orchestrator/verdicts.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { listTestGateRuns } = await import('../src/db/test-gate.js');
const { saveWorkspaceSettings } = await import('../src/db/workspace-settings.js');
const { cancelRun } = await import('../src/engine/cancellation.js');
const { EMPTY_WORKSPACE_SETTINGS } = shared;
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

type ProcDeps = import('../src/orchestrator/owner-commands.js').ProcDeps;
type ArtifactType = import('@aiteam/shared').ArtifactType;
type ArtifactMap = Map<ArtifactType, { payload: unknown }>;
type StageDefinition = import('../src/presets/feature-dev.js').StageDefinition;
type MissionPreset = import('../src/presets/feature-dev.js').MissionPreset;

// The fake test commands below steer themselves with files outside the folder,
// which the sandbox closes (it has its own tests: sandbox.test.ts).
process.env.AITEAM_SANDBOX = 'off';

const tmpFolder = () => mkdtempSync(join(tmpdir(), 'aiteam-gate-dir-'));

// --- detection -------------------------------------------------------------------

test('가짜 test 스크립트(npm 기본값, echo만, 아무것도 안 함)는 "테스트 없음"으로 본다', () => {
  for (const s of ['echo "Error: no test specified" && exit 1', '', '  ', 'echo hi', 'true', ':', 'exit 0', 'exit 1']) {
    assert.equal(gate.isPlaceholderTestScript(s), true, s);
  }
  for (const s of ['vitest run', 'jest', 'node --test', 'echo start && vitest run', 'tsx --test test/*.test.ts']) {
    assert.equal(gate.isPlaceholderTestScript(s), false, s);
  }
});

test('테스트 명령 찾기: 저장한 명령 → package.json(잠금 파일로 pnpm/yarn/npm) → pytest → 없음', () => {
  const saved = tmpFolder();
  writeFileSync(join(saved, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
  assert.deepEqual(gate.detectTestCommand(saved, '  make check  '), { command: 'make check', source: 'settings' });

  const pnpm = tmpFolder();
  writeFileSync(join(pnpm, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
  writeFileSync(join(pnpm, 'pnpm-lock.yaml'), '');
  assert.deepEqual(gate.detectTestCommand(pnpm), { command: 'pnpm test', source: 'package.json' });

  const yarn = tmpFolder();
  writeFileSync(join(yarn, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
  writeFileSync(join(yarn, 'yarn.lock'), '');
  assert.equal(gate.detectTestCommand(yarn)?.command, 'yarn test');

  const declared = tmpFolder();
  writeFileSync(join(declared, 'package.json'), JSON.stringify({ packageManager: 'pnpm@9.1.0', scripts: { test: 'jest' } }));
  writeFileSync(join(declared, 'package-lock.json'), '{}');
  assert.equal(gate.detectTestCommand(declared)?.command, 'pnpm test', 'packageManager 필드가 잠금 파일보다 먼저');

  const npm = tmpFolder();
  writeFileSync(join(npm, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(gate.detectTestCommand(npm)?.command, 'npm test');

  const placeholder = tmpFolder();
  writeFileSync(join(placeholder, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.equal(gate.detectTestCommand(placeholder), null);

  const broken = tmpFolder();
  writeFileSync(join(broken, 'package.json'), '{ not json');
  assert.equal(gate.detectTestCommand(broken), null);

  const ini = tmpFolder();
  writeFileSync(join(ini, 'pytest.ini'), '[pytest]\n');
  assert.deepEqual(gate.detectTestCommand(ini), { command: 'pytest -q', source: 'pytest' });

  const pyproject = tmpFolder();
  writeFileSync(join(pyproject, 'pyproject.toml'), '[project]\nname="x"\n\n[tool.pytest.ini_options]\naddopts="-q"\n');
  assert.equal(gate.detectTestCommand(pyproject)?.command, 'pytest -q');

  const testsDir = tmpFolder();
  mkdirSync(join(testsDir, 'tests'));
  writeFileSync(join(testsDir, 'tests', 'test_app.py'), 'def test_x():\n    assert True\n');
  mkdirSync(join(testsDir, '.venv', 'bin'), { recursive: true });
  writeFileSync(join(testsDir, '.venv', 'bin', 'pytest'), '');
  assert.equal(gate.detectTestCommand(testsDir)?.command, '.venv/bin/pytest -q', '프로젝트 venv가 있으면 그걸 쓴다');

  const jsOnlyTests = tmpFolder();
  mkdirSync(join(jsOnlyTests, 'tests'));
  writeFileSync(join(jsOnlyTests, 'tests', 'app.test.js'), '');
  assert.equal(gate.detectTestCommand(jsOnlyTests), null, 'tests 폴더에 파이썬 테스트가 없으면 pytest가 아니다');

  assert.equal(gate.detectTestCommand(tmpFolder()), null);
});

test('종료 방식 → 결과: 0 통과, 0 아님 실패, 126/127·시작 실패는 "돌리지 못함", pytest 5는 "테스트 없음"', () => {
  const r = (code: number | null, extra: object = {}) => ({ code, timedOut: false, output: '', ...extra });
  assert.equal(gate.classifyTestRun(r(0), false, 'pnpm test'), 'passed');
  assert.equal(gate.classifyTestRun(r(1), false, 'pnpm test'), 'failed');
  assert.equal(gate.classifyTestRun(r(null), false, 'pnpm test'), 'failed', '시그널로 죽음');
  assert.equal(gate.classifyTestRun(r(127), false, 'pnpx nope'), 'error');
  assert.equal(gate.classifyTestRun(r(126), false, './t.sh'), 'error');
  assert.equal(gate.classifyTestRun(r(null, { error: 'spawn ENOENT' }), false, 'x'), 'error');
  assert.equal(gate.classifyTestRun(r(null, { timedOut: true }), false, 'x'), 'timeout');
  assert.equal(gate.classifyTestRun(r(1), true, 'x'), 'cancelled');
  assert.equal(gate.classifyTestRun(r(5), false, 'pytest -q'), 'none');
  assert.equal(gate.classifyTestRun(r(5), false, '.venv/bin/pytest -q'), 'none');
  assert.equal(gate.classifyTestRun(r(5), false, 'pnpm test'), 'failed');
});

test('기준선과 비교: 원래 통과(또는 테스트 없음)였는데 지금 실패면 그때만 "깨뜨림"', () => {
  const v = shared.testGateVerdict;
  const s = (status: TestGateRecord['status']) => ({ status });
  assert.equal(v(s('passed'), s('failed')), 'passed');
  assert.equal(v(s('failed'), s('passed')), 'regressed');
  assert.equal(v(s('timeout'), s('passed')), 'regressed');
  assert.equal(v(s('failed'), s('none')), 'regressed', '테스트를 팀이 새로 만들었고 그게 실패');
  assert.equal(v(s('failed'), s('failed')), 'already-broken');
  assert.equal(v(s('failed'), s('timeout')), 'already-broken');
  assert.equal(v(s('failed'), s('error')), 'unknown-baseline');
  assert.equal(v(s('failed')), 'unknown-baseline');
  // M62: 통과하던 테스트가 사라지거나 못 돌게 되면 "테스트 없음"이 아니라 깨뜨린 것.
  assert.equal(v(s('error'), s('passed')), 'regressed');
  assert.equal(v(s('none'), s('passed')), 'regressed');
  assert.equal(v(s('error'), s('failed')), 'not-run');
  assert.equal(v(s('error')), 'not-run');
  assert.equal(v(s('none'), s('failed')), 'none');
  assert.equal(v(s('none'), s('none')), 'none');
  assert.equal(v(s('cancelled'), s('passed')), 'not-run');
});

test('테스트 환경: 서버의 열쇠와 DB 경로는 빼고, CI 모드에 색은 끈다', () => {
  const env = gate.testGateEnv({
    PATH: '/bin',
    HOME: '/Users/me',
    CLAUDE_CODE_OAUTH_TOKEN: 'secret',
    ANTHROPIC_API_KEY: 'k',
    GITHUB_TOKEN: 'g',
    GH_TOKEN: 'g2',
    OPENAI_API_KEY: 'o',
    DB_PATH: '/live/aiteam.db',
  });
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'OPENAI_API_KEY', 'DB_PATH']) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.PATH, '/bin');
  assert.equal(env.CI, '1');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(gate.testGateEnv({ CI: 'true' }).CI, 'true', '이미 있으면 그대로');
});

test('시간 제한: 기본 10분, AITEAM_TEST_GATE_TIMEOUT_MIN으로 조정 / AITEAM_TEST_GATE=0이면 끔', () => {
  assert.equal(gate.testGateTimeoutMs({}), 10 * 60_000);
  assert.equal(gate.testGateTimeoutMs({ AITEAM_TEST_GATE_TIMEOUT_MIN: '3' }), 3 * 60_000);
  assert.equal(gate.testGateTimeoutMs({ AITEAM_TEST_GATE_TIMEOUT_MIN: 'abc' }), 10 * 60_000);
  assert.equal(gate.testGateEnabled({}), true);
  assert.equal(gate.testGateEnabled({ AITEAM_TEST_GATE: '0' }), false);
});

test('테스트 실행: 정한 시간·환경으로 돌리고, 출력은 색 코드를 빼고 끝 4천 자만', async () => {
  let seen: { cmd: string; cwd: string; timeout: number; env?: NodeJS.ProcessEnv } | null = null;
  const deps = {
    runShell: async (cmd: string, cwd: string, timeout: number, opts?: { env?: NodeJS.ProcessEnv }) => {
      seen = { cmd, cwd, timeout, env: opts?.env };
      return { code: 1, timedOut: false, output: `${'x'.repeat(9000)}\n\u001b[31mFAIL\u001b[0m src/a.test.ts` };
    },
  } as unknown as ProcDeps;
  let t = 1000;
  const result = await gate.runTestCommand('pnpm test', '/w', { deps, timeoutMs: 1234, now: () => (t += 500) });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.durationMs, 500);
  assert.ok(result.outputTail.endsWith('FAIL src/a.test.ts'), result.outputTail.slice(-40));
  assert.ok(result.outputTail.length <= gate.TEST_GATE_OUTPUT_MAX_CHARS + 1);
  assert.equal(seen!.cmd, 'pnpm test');
  assert.equal(seen!.cwd, '/w');
  assert.equal(seen!.timeout, 1234);
  assert.equal(seen!.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test('진짜 셸: 취소하면 테스트 프로세스를 바로 멈춘다', async () => {
  const abort = new AbortController();
  const started = Date.now();
  setTimeout(() => abort.abort(), 300);
  const result = await gate.runTestCommand('sleep 30', tmpFolder(), { signal: abort.signal, timeoutMs: 60_000 });
  assert.equal(result.status, 'cancelled');
  assert.ok(Date.now() - started < 10_000, `너무 오래 걸렸어요: ${Date.now() - started}ms`);
});

test('팀원이 직접 못 돌리는 테스트 명령을 알아본다 (에이전트 Bash 규칙 그대로)', () => {
  const ws = tmpFolder();
  assert.equal(gate.agentCanRunTestCommand(ws, 'pnpm test'), true);
  assert.equal(gate.agentCanRunTestCommand(ws, 'npm run test:unit'), true);
  assert.equal(gate.agentCanRunTestCommand(ws, 'pnpm test && pnpm lint'), false);
  assert.equal(gate.agentCanRunTestCommand(ws, 'bun test'), false);
  assert.equal(gate.agentCanRunTestCommand(ws, './scripts/test.sh'), false);
});

// --- quota saver, one place ----------------------------------------------------------

test('작은 변경 자동 승인: 서버 테스트 통과면 팀장은 40줄까지, 테스트가 없으면 25줄까지, 깨졌으면 안 건너뜀', () => {
  const input = (over: Partial<import('../src/orchestrator/test-gate.js').AutoSkipInput>) => ({
    produces: 'review' as const,
    hasCode: true,
    changedLines: 30,
    gate: { verdict: 'passed' as const, command: 'pnpm test' },
    securityConcern: false,
    ...over,
  });
  const passed = gate.autoSkipSummary(input({}));
  assert.match(passed ?? '', /^자동 승인: 서버가 돌린 테스트\(`pnpm test`\)가 통과했고 변경이 30줄로 작아/);
  assert.equal(gate.autoSkipSummary(input({ changedLines: 41 })), null);
  assert.equal(gate.autoSkipSummary(input({ gate: { verdict: 'none', command: '' } })), null, '테스트 없음 + 30줄은 리뷰');
  assert.match(gate.autoSkipSummary(input({ gate: null, changedLines: 4 })) ?? '', /^자동 승인: 변경이 4줄로 작아 리뷰 세션을 생략했어요/);
  assert.equal(gate.autoSkipSummary(input({ gate: { verdict: 'regressed', command: 'x' }, changedLines: 3 })), null);
  assert.equal(gate.autoSkipSummary(input({ securityConcern: true, changedLines: 3 })), null, '보안 지적이 있으면 팀장은 본다');
  assert.equal(gate.autoSkipSummary(input({ changedLines: 0 })), null, '바뀐 게 없다는 주장은 팀장이 확인');
  assert.equal(gate.autoSkipSummary(input({ hasCode: false, changedLines: 3 })), null);
  // QA keeps the old size; security too, and is not about tests.
  assert.equal(gate.autoSkipSummary(input({ produces: 'test-result', changedLines: 30 })), null);
  assert.match(gate.autoSkipSummary(input({ produces: 'test-result', changedLines: 10 })) ?? '', /QA 세션/);
  assert.match(gate.autoSkipSummary(input({ produces: 'security-review', changedLines: 0 })) ?? '', /^자동 통과: 바뀐 코드가 없어/);
  assert.match(
    gate.autoSkipSummary(input({ produces: 'security-review', changedLines: 10, gate: { verdict: 'regressed', command: 'x' } })) ?? '',
    /보안 점검 세션/,
  );
  assert.equal(gate.autoSkipSummary(input({ produces: 'plan' })), null);
  // A skipped review still reads as approval to the PR step and the verdict.
  assert.ok(/승인/.test(passed!) && !/반려|조건부/.test(passed!));
});

test('보안 지적 알아보기, 바뀐 줄 세기', () => {
  const flagged = (summary: string) => gate.securityFlagged({ summary });
  assert.equal(flagged('보완 필요\n위협 모델: …'), true);
  assert.equal(flagged('치명적 결함 — 토큰이 로그에 남아요'), true);
  assert.equal(flagged('보안 이상 없음'), false);
  assert.equal(flagged('**보안 이상 없음** (치명·중요 지적 없음)'), false);
  // "자동"으로 시작해도 보고는 보고다. 400자 뒤의 요약도 읽는다.
  assert.equal(flagged('자동 로그인 점검을 했어요\n치명적 결함 — 비밀번호 없이 들어가져요'), true);
  assert.equal(flagged(`${'살펴본 것을 적어요. '.repeat(60)}\n보완 필요`), true);
  // 세 라벨을 하나도 안 썼으면 앞부분의 심각도 표시를 본다.
  assert.equal(flagged('1. auth.js:3 — 토큰이 로그에 남아요 — 치명'), true);
  assert.equal(flagged('살펴봤어요'), false);
  assert.equal(flagged('자동 승인: 변경이 3줄로 작아 보안 점검 세션을 생략했어요 (토큰 절약). git 커밋에서 직접 확인 가능.'), false);
  assert.equal(gate.securityFlagged({ summary: '치명적 결함', autoSkipped: true }), false, '생략은 표시로 안다');
  assert.equal(gate.securityFlagged(undefined), false);
  const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@\n-old\n+new\n+more\n context';
  assert.equal(gate.countChangedLines([patch, '+one']), 4);
});

// --- where the gate runs, and who fixes ------------------------------------------------

const S = (stage: string, produces: StageDefinition['produces'], consumes: StageDefinition['consumes'] = []): StageDefinition => ({
  stage,
  consumes,
  produces,
  permissionMode: 'acceptEdits',
  maxTurns: 5,
});

test('관문 위치: 코드 단계가 다 끝난 뒤의 첫 검토 단계 앞 (중간 검토 앞은 아님)', () => {
  const full = [S('pm', 'plan'), S('backend', 'diff'), S('frontend', 'ui-diff'), S('qa', 'test-result'), S('techlead', 'review'), S('ceo', 'direction')];
  assert.deepEqual(full.map((_, i) => gate.isGateBoundary(full, i)), [false, false, false, true, true, false]);
  const odd = [S('backend', 'diff'), S('qa', 'test-result'), S('frontend', 'ui-diff'), S('techlead', 'review')];
  assert.deepEqual(odd.map((_, i) => gate.isGateBoundary(odd, i)), [false, false, false, true]);
  assert.equal(gate.presetWritesCode(full), true);
  assert.equal(gate.presetWritesCode([S('pm', 'plan')]), false);
});

test('고칠 사람: 마지막으로 코드를 바꾼 엔지니어 — 기회는 한 번', () => {
  const stages = [S('pm', 'plan'), S('backend', 'diff'), S('frontend', 'ui-diff'), S('techlead', 'review')];
  const art = (files: string[]) => ({ payload: { filesChanged: files } as unknown });
  const both: ArtifactMap = new Map([['diff', art(['a.ts'])], ['ui-diff', art(['b.tsx'])], ['plan', { payload: {} }]]);
  const fix = gate.buildTestFixStage(stages, 3, both);
  assert.equal(fix?.stage, 'frontend');
  assert.equal(fix?.produces, 'test-fix');
  assert.deepEqual(fix?.consumes, ['diff', 'ui-diff']);
  const backendOnly: ArtifactMap = new Map([['diff', art(['a.ts'])], ['ui-diff', art([])]]);
  assert.equal(gate.buildTestFixStage(stages, 3, backendOnly)?.stage, 'backend', '아무것도 안 바꾼 사람에게 보내지 않는다');
  assert.equal(gate.buildTestFixStage([S('pm', 'plan')], 1, new Map()), null);
  assert.equal(gate.testFixUsed(stages, new Map([['test-fix', art([])]]) as ArtifactMap), true);
  assert.equal(gate.testFixUsed([...stages, S('backend', 'test-fix')], new Map()), true);
  assert.equal(gate.testFixUsed(stages, both), false);
});

test('고치는 엔지니어와 검토자에게 가는 글: 명령, 기준선, 출력 끝, 꼼수 금지', () => {
  const rec = (over: Partial<TestGateRecord> = {}): TestGateRecord => ({
    id: 1,
    kind: 'check',
    command: 'pnpm test',
    source: 'settings',
    status: 'failed',
    exitCode: 1,
    durationMs: 12_000,
    outputTail: 'FAIL src/sum.test.ts > adds',
    headSha: 'abc',
    createdAt: '2026-12-07T00:00:00.000Z',
    ...over,
  });
  const fix = gate.renderTestFixPrompt(rec(), true);
  assert.ok(fix.startsWith(gate.TEST_FIX_HEADING));
  assert.ok(fix.includes('`pnpm test`') && fix.includes('종료 코드 1, 12초'));
  assert.ok(fix.includes('FAIL src/sum.test.ts > adds'));
  assert.ok(/지우거나, 건너뛰게\(skip\)/.test(fix));
  assert.ok(gate.renderTestFixPrompt(rec(), false).includes('직접 돌릴 수 없는'));

  assert.match(fix, /고칠 수 없거나 테스트가 틀렸으면 `막힘: 이유` 한 줄/);

  const state = (latest: TestGateRecord, baseline?: TestGateRecord) => ({
    latest,
    baseline,
    verdict: shared.testGateVerdict(latest, baseline),
    checks: 1,
    flaky: false,
    brokeBefore: true,
  });
  const base = rec({ kind: 'baseline', status: 'passed', exitCode: 0 });
  assert.match(gate.renderTestGateForReviewer(state(rec({ status: 'passed', exitCode: 0 }), base), true), /통과.*고친 뒤 통과/);
  assert.match(gate.renderTestGateForReviewer(state(rec(), base), false), /이번 변경이 테스트를 깨뜨렸어요.*승인하지 마세요/s);
  assert.match(gate.renderTestGateForReviewer(state(rec(), rec({ kind: 'baseline' })), false), /원래부터 깨져 있던/);
  assert.match(gate.renderTestGateForReviewer(state(rec({ status: 'none', command: '' })), false), /찾지 못해/);
  assert.equal(gate.renderTestGateForReviewer({ verdict: null, checks: 0, flaky: false, brokeBefore: false }, false), '');
  assert.match(gate.testGateBlockReason(state(rec(), base), true), /테스트가 통과하지 않아요 \(`pnpm test`, 종료 코드 1\).*한 번 고치게 했지만/);

  // M62: 사라진 테스트 — 작업 전 명령을 알려 주고, 사용자에게는 "실행되지 않아요".
  const gone = rec({ status: 'none', command: '', source: null, exitCode: null, outputTail: '' });
  const goneFix = gate.renderTestFixPrompt(gone, true, base);
  assert.ok(goneFix.includes('`pnpm test`') && goneFix.includes('실행되지 않아요'), goneFix);
  assert.ok(!goneFix.includes('``'), '빈 명령이 새어 나가지 않는다');
  assert.match(gate.renderTestGateForReviewer(state(gone, base), false), /`pnpm test` → 이제 실행되지 않아요.*승인하지 마세요/s);
  assert.match(gate.testGateBlockReason(state(gone, base), false), /^작업 전에 통과하던 테스트가 이제 실행되지 않아요 \(작업 전 명령 `pnpm test`\)/);

  // M62: 타입 검사는 따로 — 테스트가 통과해도 타입 검사 회귀가 보인다.
  const types = (over: Partial<TestGateRecord>) => rec({ subject: 'typecheck', command: 'pnpm run typecheck', ...over });
  const typeBase = types({ kind: 'baseline', status: 'passed', exitCode: 0 });
  const typeBroken = state(types({ status: 'failed', exitCode: 2, outputTail: 'TS2322' }), typeBase);
  const passing = state(rec({ status: 'passed', exitCode: 0 }), base);
  const review = gate.renderTestGateForReviewer(passing, false, typeBroken);
  assert.match(review, /`pnpm test` → 통과/);
  assert.match(review, /타입 검사 `pnpm run typecheck` → 실패 \(종료 코드 2.*승인하지 마세요.*TS2322/s);
  const reason = gate.testGateBlockReason(passing, false, typeBroken);
  assert.match(reason, /^서버가 돌린 타입 검사가 통과하지 않아요 \(`pnpm run typecheck`, 종료 코드 2\)/);
  assert.ok(!reason.includes('테스트가'), reason);
  const typeFix = gate.renderGateFixPrompt([passing, typeBroken], () => true);
  assert.ok(typeFix.startsWith(gate.TYPECHECK_FIX_HEADING), typeFix);
  assert.ok(!typeFix.includes(gate.TEST_FIX_HEADING));
  assert.match(typeFix, /`막힘: 이유`/);
  const both = gate.renderGateFixPrompt([state(rec(), base), typeBroken], () => true);
  assert.ok(both.includes(gate.TEST_FIX_HEADING) && both.includes(gate.TYPECHECK_FIX_HEADING));
  assert.equal(gate.renderGateFixPrompt([passing], () => true), '');
});

test('M62 리뷰 자동 생략: 테스트가 증명하지 못하거나, 재검토·QA 실패·꼼수 의심이면 팀장은 3줄이어도 본다', () => {
  type Input = import('../src/orchestrator/test-gate.js').AutoSkipInput;
  const input = (over: Partial<Input>): Input => ({
    produces: 'review',
    hasCode: true,
    changedLines: 3,
    gate: { verdict: 'passed', command: 'pnpm test' },
    securityConcern: false,
    ...over,
  });
  assert.ok(gate.autoSkipSummary(input({})));
  for (const verdict of ['regressed', 'already-broken', 'unknown-baseline', 'not-run'] as const) {
    assert.equal(gate.autoSkipSummary(input({ gate: { verdict, command: 'x' } })), null, verdict);
  }
  for (const over of [{ typecheckBroke: true }, { reReview: true }, { qaFailed: true }, { integrityConcern: true }]) {
    assert.equal(gate.autoSkipSummary(input(over)), null, JSON.stringify(over));
  }
  assert.ok(gate.autoSkipSummary(input({ gate: { verdict: 'none', command: '' } })), '테스트가 없는 폴더의 작은 변경은 그대로 생략');
  assert.equal(gate.autoSkipSummary(input({ produces: 'test-result', typecheckBroke: true })), null, '타입 검사가 깨지면 QA도 본다');
  assert.ok(gate.autoSkipSummary(input({ produces: 'test-result', gate: { verdict: 'already-broken', command: 'x' } })));
});

test('M62 리뷰 자동 생략: 턴 제한에 끊겼거나 변경 검사를 못 했으면 팀장이 본다', () => {
  type Input = import('../src/orchestrator/test-gate.js').AutoSkipInput;
  const input = (over: Partial<Input>): Input => ({
    produces: 'review',
    hasCode: true,
    changedLines: 3,
    gate: null,
    securityConcern: false,
    ...over,
  });
  assert.ok(gate.autoSkipSummary(input({ turnLimit: false, changesUnchecked: false })));
  assert.equal(gate.autoSkipSummary(input({ turnLimit: true })), null);
  assert.equal(gate.autoSkipSummary(input({ changesUnchecked: true })), null);
  assert.equal(gate.autoSkipSummary(input({ turnLimit: true, gate: { verdict: 'passed', command: 'x' } })), null);
});

test('M62 서버의 생략 문구는 모두 서버의 것으로 알아본다', () => {
  const base = { hasCode: true, securityConcern: false, gate: null };
  const summaries = [
    gate.autoSkipSummary({ ...base, produces: 'review', changedLines: 3 }),
    gate.autoSkipSummary({ ...base, produces: 'security-review', changedLines: 3 }),
    gate.autoSkipSummary({ ...base, produces: 'test-result', changedLines: 3 }),
    gate.autoSkipSummary({ ...base, produces: 'security-review', changedLines: 0 }),
    gate.autoSkipSummary({ ...base, produces: 'review', changedLines: 30, gate: { verdict: 'passed', command: 'npm test -- `x`' } }),
  ];
  for (const summary of summaries) {
    assert.ok(summary);
    assert.equal(isServerSkipText(summary), true, summary);
  }
});

test('M62 의존성이 있는데 설치가 안 된 폴더를 알아본다', () => {
  const folder = (files: Record<string, string>) => {
    const dir = tmpFolder();
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  const deps = JSON.stringify({ devDependencies: { vitest: '^1' } });
  assert.equal(gate.dependenciesNotInstalled(folder({ 'package.json': deps })), true);
  assert.equal(gate.dependenciesNotInstalled(folder({ 'package.json': deps, '.pnp.cjs': '' })), false);
  const installed = folder({ 'package.json': deps });
  mkdirSync(join(installed, 'node_modules'));
  assert.equal(gate.dependenciesNotInstalled(installed), false);
  for (const text of ['{"scripts":{"test":"node --test"}}', '{"dependencies":{}}', 'null', '{ broken']) {
    assert.equal(gate.dependenciesNotInstalled(folder({ 'package.json': text })), false, text);
  }
  assert.equal(gate.dependenciesNotInstalled(folder({})), false);
});

// --- routes -------------------------------------------------------------------------

test('폴더 설정 저장: 팀원이 못 돌리는 테스트 명령도 저장되고, 그렇다고 알려 준다', async () => {
  const ws = initWorkspace();
  const put = async (testCommand: string) => {
    const res = await app.inject({ method: 'PUT', url: '/api/workspace-settings', payload: { path: ws, testCommand } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as WorkspaceSettingsView;
  };
  const chained = await put('pnpm test && pnpm lint');
  assert.equal(chained.settings.testCommand, 'pnpm test && pnpm lint', '저장은 된다');
  assert.equal(chained.testCommandAgentBlocked, true);
  assert.equal((await put('bun test')).testCommandAgentBlocked, true);
  assert.equal((await put('./scripts/test.sh')).testCommandAgentBlocked, true);
  assert.equal((await put('pnpm test')).testCommandAgentBlocked, false);
  assert.equal((await put('')).testCommandAgentBlocked, false, '비워 두면 할 말이 없다');
  const got = await app.inject({ method: 'GET', url: `/api/workspace-settings?path=${encodeURIComponent(ws)}` });
  assert.equal((got.json() as WorkspaceSettingsView).testCommandAgentBlocked, false);
});

// --- the pipeline, fake engine, real shell commands as the test suite -----------------

const smallTask: MissionPreset = {
  name: 'gate-small',
  stages: [{ stage: 'backend', consumes: [], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 5 }],
};

async function runWith(testCommand: string, preset: MissionPreset = smallTask, prompt = '관문 테스트') {
  const ws = initWorkspace();
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand });
  writeFileSync(promptLog, '');
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: prompt, preset, workspacePath: ws });
  return { ws, run, result, records: listTestGateRuns(run.id), artifacts: listArtifactsByRun(run.id) };
}

const promptsOf = (stage: string) =>
  readFileSync(promptLog, 'utf8')
    .split('=== ')
    .filter((s) => s.startsWith(`${stage}\n`));

test('작은 작업(엔지니어 혼자)도 서버가 테스트를 돌린다 — 깨뜨렸고 한 번 고쳐도 안 되면 "완료"가 아니다', async () => {
  // The command itself is in every engineer prompt (folder settings), so the
  // marker its output prints is spelled so the command text never contains it.
  const { run, result, records, artifacts } = await runWith('test ! -f backend.txt || { echo GATE-FAIL""-OUT; exit 1; }');

  assert.equal(result.status, 'completed', '단계는 다 돌았다');
  assert.equal(result.verdict, 'rejected', '테스트가 깨진 채로 승인일 수 없다');
  assert.equal(result.testsFailed, true);
  assert.deepEqual(
    records.map((r) => `${r.kind}:${r.status}`),
    ['baseline:passed', 'check:failed', 'check:failed', 'check:failed', 'check:failed'],
    '기준선 → 확인(흔들린 건지 한 번 더) → 고친 뒤 다시 확인(한 번 더)',
  );
  assert.equal(gate.gateState(run.id).flaky, false);
  assert.ok(records.every((r) => r.command.startsWith('test ! -f backend.txt') && r.source === 'settings'));
  assert.ok(records[1].outputTail.includes('GATE-FAIL-OUT'));
  assert.equal(records[1].headSha, records[2].headSha);
  assert.equal(artifacts.filter((a) => a.type === 'test-fix').length, 1, '고칠 기회는 딱 한 번');

  const backendPrompts = promptsOf('backend');
  assert.equal(backendPrompts.length, 2);
  assert.ok(!backendPrompts[0].includes(gate.TEST_FIX_HEADING));
  assert.ok(!backendPrompts[0].includes('GATE-FAIL-OUT'));
  assert.ok(backendPrompts[1].includes(gate.TEST_FIX_HEADING), '두 번째는 실패를 고치는 차례');
  assert.ok(backendPrompts[1].includes('GATE-FAIL-OUT'), '실패 출력이 함께 간다');

  const reason = getRun(run.id)!.lastPauseReason ?? '';
  assert.match(reason, /서버가 돌린 테스트가 통과하지 않아요/);
  assert.match(reason, /한 번 고치게 했지만/);
});

test('고친 뒤 통과하면 평소처럼 완료', async () => {
  // Fails until the fix pass's prompt (which carries the failing output) has
  // been handed out. Neither spelling in the command matches the regex itself.
  const { result, records, artifacts } = await runWith(
    `test ! -f backend.txt || grep -q 'GATE-FIX[E]D' "${promptLog}" || { echo GATE-FIX""ED; exit 1; }`,
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.verdict, 'approved');
  assert.equal(result.testsFailed, undefined);
  assert.deepEqual(records.map((r) => `${r.kind}:${r.status}`), ['baseline:passed', 'check:failed', 'check:failed', 'check:passed']);
  const fix = artifacts.find((a) => a.type === 'test-fix');
  assert.ok(fix, '고친 기록이 남는다');
  assert.ok(((fix!.payload as DiffPayload).filesChanged ?? []).includes('backend.txt'));
});

test('원래부터 깨져 있던 테스트는 팀 탓으로 막지 않는다', async () => {
  const { run, result, records, artifacts } = await runWith('echo always-broken; exit 1');
  assert.equal(result.status, 'completed');
  assert.equal(result.verdict, 'approved');
  assert.deepEqual(records.map((r) => `${r.kind}:${r.status}`), ['baseline:failed', 'check:failed']);
  assert.equal(shared.testGateVerdict(records[1], records[0]), 'already-broken');
  assert.ok(!artifacts.some((a) => a.type === 'test-fix'), '원래 깨진 테스트로 고치러 보내지 않는다');
  assert.equal(getRun(run.id)!.lastPauseReason, null);
});

test('테스트가 없는 폴더는 건너뛰고 "테스트 없음"으로 남긴다 (실패 아님)', async () => {
  const { result, records } = await runWith('');
  assert.equal(result.status, 'completed');
  assert.equal(result.verdict, 'approved');
  assert.ok(records.length >= 1 && records.every((r) => r.status === 'none' && r.command === ''));
  assert.equal(records[0].kind, 'baseline');
});

test('AITEAM_TEST_GATE=0이면 관문을 아예 안 돈다', async () => {
  process.env.AITEAM_TEST_GATE = '0';
  try {
    const { result, records } = await runWith('echo never-run; exit 1');
    assert.equal(result.verdict, 'approved');
    assert.deepEqual(records, []);
  } finally {
    delete process.env.AITEAM_TEST_GATE;
  }
});

const withLead: MissionPreset = {
  name: 'gate-lead',
  stages: [
    { stage: 'backend', consumes: [], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 5 },
    { stage: 'techlead', consumes: ['diff'], produces: 'review', permissionMode: 'plan', maxTurns: 5 },
  ],
};

test('서버 테스트가 통과했고 40줄 이하면 팀장 리뷰를 건너뛰고 이유를 남긴다 — 테스트가 없으면 25줄 기준 그대로', async () => {
  process.env.AITEAM_TEST_BIG_DIFF = '1'; // the fake backend writes 40 lines
  try {
    const passing = await runWith('true', withLead);
    const review = passing.artifacts.find((a) => a.type === 'review');
    assert.match((review?.payload as { summary: string }).summary, /^자동 승인: 서버가 돌린 테스트\(`true`\)가 통과했고 변경이 40줄로 작아/);
    assert.equal((review?.payload as { autoSkipped?: boolean }).autoSkipped, true, '서버의 문구라고 표시해 둔다');
    assert.equal(promptsOf('techlead').length, 0, '팀장 세션은 열리지 않았다');
    assert.equal(passing.result.verdict, 'approved');

    const untested = await runWith('', withLead);
    const realReview = untested.artifacts.find((a) => a.type === 'review');
    assert.match((realReview?.payload as { summary: string }).summary, /\[fake techlead\]/, '테스트가 없으면 40줄은 팀장이 본다');
  } finally {
    delete process.env.AITEAM_TEST_BIG_DIFF;
  }
});

// --- M62: 흔들리는 테스트, 사라진 테스트, 타입 검사 --------------------------------------

test('작업 전에 통과하던 테스트가 한 번만 실패하면 수정 담당을 부르지 않는다 — 흔들린 테스트로 남긴다', async () => {
  const counter = join(dir, 'flaky-count');
  // 두 번째 실행만 실패한다.
  const { run, result, records, artifacts } = await runWith(
    `n=$(cat "${counter}" 2>/dev/null || echo 0); echo $((n+1)) > "${counter}"; [ "$n" != 1 ]`,
  );
  assert.deepEqual(records.map((r) => `${r.kind}:${r.status}`), ['baseline:passed', 'check:failed', 'check:passed']);
  assert.ok(!artifacts.some((a) => a.type === 'test-fix'), '수정 세션을 쓰지 않는다');
  assert.equal(promptsOf('backend').length, 1);
  assert.equal(result.verdict, 'approved');
  const state = gate.gateState(run.id);
  assert.equal(state.flaky, true);
  assert.equal(state.verdict, 'passed');
  assert.equal(state.brokeBefore, false);
  assert.match(gate.renderTestGateForReviewer(state, false), /흔들리는 테스트/);
});

test('작업 뒤 테스트가 127로 못 돌면 실패다 — 작업 전 명령을 알려 고치게 하고, 그대로면 봐주세요', async () => {
  const { run, result, artifacts } = await runWith('test ! -f backend.txt || exit 127');
  assert.equal(result.verdict, 'rejected');
  assert.equal(result.testsFailed, true);
  assert.equal(artifacts.filter((a) => a.type === 'test-fix').length, 1);
  assert.match(promptsOf('backend')[1], /작업 전에는 서버가 `test ! -f backend\.txt \|\| exit 127`를 돌려 통과했는데/);
  assert.match(getRun(run.id)!.lastPauseReason ?? '', /작업 전에 통과하던 테스트가 이제 실행되지 않아요/);
});

/** A checkpoint over a real folder with a scripted shell: what the gate decides after the files changed. */
async function checkpointAfter(
  files: Record<string, string>,
  change: (ws: string) => void,
  runId: string,
) {
  const ws = initWorkspace(files);
  const deps = { runShell: async () => ({ code: 0, timedOut: false, output: '' }) } as unknown as ProcDeps;
  const ctx = { runId, cwd: ws, savedCommand: () => '', deps };
  gate.recordTestMeasurement(runId, 'baseline', await gate.measureFolderTests(ctx), 'before');
  gate.recordTestMeasurement(runId, 'baseline', await gate.measureFolderTypecheck(ctx), 'before');
  change(ws);
  const step = await gate.testGateCheckpoint({
    ctx,
    headSha: 'after',
    stages: smallTask.stages,
    upTo: 1,
    artifacts: new Map(),
  });
  return { step, tests: gate.gateState(runId), types: gate.typecheckState(runId) };
}

const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

test('test 스크립트를 지우거나 echo ok로 바꾸면 "테스트 없음"이 아니라 깨뜨린 것 (pytest가 대신 돌지도 않는다)', async () => {
  const before = { 'package.json': pkg({ test: 'vitest run' }) };
  for (const [i, after] of [pkg({}), pkg({ test: 'echo ok' }), '{ not json'].entries()) {
    const { step, tests } = await checkpointAfter(before, (ws) => writeFileSync(join(ws, 'package.json'), after), `gone-${i}`);
    assert.equal(tests.latest?.status, 'none', after);
    assert.equal(tests.verdict, 'regressed', after);
    assert.equal(step.kind, 'fix', after);
  }
  const mixed = await checkpointAfter(
    { ...before, 'pytest.ini': '[pytest]\n' },
    (ws) => writeFileSync(join(ws, 'package.json'), pkg({})),
    'gone-mixed',
  );
  assert.equal(mixed.tests.verdict, 'regressed');
});

test('typecheck 스크립트가 있던 폴더에서 지우면 타입 검사 회귀, 처음부터 없던 폴더는 기록도 없다', async () => {
  const removed = await checkpointAfter(
    { 'package.json': pkg({ test: 'vitest run', typecheck: 'tsc --noEmit' }) },
    (ws) => writeFileSync(join(ws, 'package.json'), pkg({ test: 'vitest run' })),
    'types-gone',
  );
  assert.equal(removed.tests.verdict, 'passed');
  assert.equal(removed.types.verdict, 'regressed');
  assert.equal(removed.step.kind, 'fix');

  const never = await checkpointAfter(
    { 'package.json': pkg({ test: 'vitest run' }) },
    (ws) => writeFileSync(join(ws, 'package.json'), pkg({ test: 'vitest run', typecheck: 'tsc --noEmit' })),
    'types-never',
  );
  assert.equal(never.types.verdict, null);
  assert.equal(never.types.baseline, undefined);
  assert.equal(never.step.kind, 'continue');
});

/** Like runWith, in a folder whose package.json has a `typecheck` script (run for real through npm). */
async function runTyped(typecheck: string, testCommand: string, preset: MissionPreset = smallTask) {
  const ws = initWorkspace({ 'package.json': pkg({ typecheck }) });
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand });
  writeFileSync(promptLog, '');
  const run = createRun({ task: '타입 관문', preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: '타입 관문', preset, workspacePath: ws });
  const records = listTestGateRuns(run.id);
  const of = (subject: 'test' | 'typecheck') =>
    records.filter((r) => r.subject === subject).map((r) => `${r.kind}:${r.status}`);
  return { run, result, records, of, artifacts: listArtifactsByRun(run.id) };
}

test('타입 검사를 깨뜨리면 테스트가 통과해도 수정 1회, 그대로면 팀장이 보고 "완료"가 아니다', async () => {
  const { run, result, of, artifacts } = await runTyped('test ! -f backend.txt', 'true', withLead);
  assert.deepEqual(of('typecheck').slice(0, 2), ['baseline:passed', 'check:failed']);
  assert.ok(of('test').every((r) => r.endsWith(':passed')), String(of('test')));
  assert.equal(artifacts.filter((a) => a.type === 'test-fix').length, 1);
  const fixPrompt = promptsOf('backend')[1];
  assert.ok(fixPrompt.includes(gate.TYPECHECK_FIX_HEADING) && !fixPrompt.includes(gate.TEST_FIX_HEADING));
  assert.equal(promptsOf('techlead').length, 1, '작은 변경이어도 타입 검사 회귀면 팀장이 본다');
  assert.match(promptsOf('techlead')[0], /타입 검사 `npm run typecheck` → 실패/);
  assert.equal(result.verdict, 'rejected');
  assert.equal(result.testsFailed, true);
  assert.match(getRun(run.id)!.lastPauseReason ?? '', /타입 검사가 통과하지 않아요 \(`npm run typecheck`/);
});

test('원래 깨진 타입 검사는 테스트 회귀를 가리지 않는다', async () => {
  const { run, result, of } = await runTyped('false', 'test ! -f backend.txt');
  assert.deepEqual(of('typecheck').slice(0, 2), ['baseline:failed', 'check:failed']);
  assert.equal(gate.typecheckState(run.id).verdict, 'already-broken');
  assert.equal(gate.gateState(run.id).verdict, 'regressed');
  assert.equal(result.testsFailed, true);
  assert.ok(!(getRun(run.id)!.lastPauseReason ?? '').includes('타입 검사'));
});

test('타입 검사도 고친 뒤 통과하면 완료, AITEAM_TEST_GATE=0이면 타입 검사도 안 돈다', async () => {
  const fixed = await runTyped(`test ! -f backend.txt || grep -q 'TYPECHECK_FIX_DON[E]' "${promptLog}" || { echo TYPECHECK_FIX_DON""E; exit 1; }`, '');
  assert.deepEqual(fixed.of('typecheck'), ['baseline:passed', 'check:failed', 'check:passed']);
  assert.equal(fixed.result.verdict, 'approved');

  process.env.AITEAM_TEST_GATE = '0';
  try {
    const off = await runTyped('false', 'false');
    assert.deepEqual(off.records, []);
  } finally {
    delete process.env.AITEAM_TEST_GATE;
  }
});

test('원래부터 깨진 테스트면 작은 변경이라도 팀장이 본다', async () => {
  const { result } = await runWith('exit 1', withLead);
  assert.equal(promptsOf('techlead').length, 1);
  assert.equal(result.verdict, 'approved');
});

test('재작업 뒤 재검토는 작은 변경이어도 생략하지 않는다', async () => {
  const { insertArtifact } = await import('../src/db/artifacts.js');
  const ws = initWorkspace();
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'true' });
  writeFileSync(promptLog, '');
  const run = createRun({ task: '재검토', preset: withLead, tokenBudget: 200_000 });
  const code = { summary: '구현', filesChanged: ['a.ts'], patch: '+one' };
  for (const [type, payload] of [
    ['diff', code],
    ['review', { summary: '조건부 승인 — 고쳐 주세요' }],
    ['rework', code],
  ] as const) {
    insertArtifact({ id: `${run.id}-${type}`, runId: run.id, type, producedBy: 'backend', parentIds: [], payload });
  }
  await runPipeline({ runId: run.id, task: '재검토', preset: withLead, workspacePath: ws });
  assert.equal(promptsOf('techlead').length, 1, '2줄짜리 재작업도 팀장이 다시 본다');
});

test('테스트를 돌리는 중에 취소하면 그 자리에서 멈춘다', async () => {
  const ws = initWorkspace();
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'sleep 30' });
  const run = createRun({ task: '취소 테스트', preset: smallTask, tokenBudget: 200_000 });
  const started = Date.now();
  setTimeout(() => cancelRun(run.id), 400);
  const result = await runPipeline({ runId: run.id, task: '취소 테스트', preset: smallTask, workspacePath: ws });
  assert.equal(result.status, 'cancelled');
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started}ms`);
  assert.equal(getRun(run.id)!.status, 'cancelled');
  assert.match(getRun(run.id)!.lastPauseReason ?? '', /테스트를 돌리는 중에 취소/);
  assert.deepEqual(listTestGateRuns(run.id), [], '취소된 실행은 결과로 남기지 않는다');
});

test('GET /api/runs/:id/test-gate: 기록을 오래된 순서로, 이상한 번호는 거절', async () => {
  const { run } = await runWith('true');
  const res = await app.inject({ method: 'GET', url: `/api/runs/${run.id}/test-gate` });
  assert.equal(res.statusCode, 200);
  const { records } = res.json() as { records: TestGateRecord[] };
  assert.deepEqual(records.map((r) => `${r.kind}:${r.status}`), ['baseline:passed', 'check:passed']);
  assert.ok(records[0].id < records[1].id);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/bad%20id/test-gate' })).statusCode, 400);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/runs/no-such-run/test-gate' })).json(), { records: [] });
});
