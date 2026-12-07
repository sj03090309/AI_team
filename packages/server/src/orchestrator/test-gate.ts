import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  formatTestDuration,
  testGateVerdict,
  type ArtifactType,
  type DiffPayload,
  type TestCommandSource,
  type TestGateKind,
  type TestGateRecord,
  type TestGateStatus,
  type TestGateVerdict,
} from '@aiteam/shared';
import { hasRetryPass } from '../db/run-stages.js';
import { insertTestGateRun, listTestGateRuns } from '../db/test-gate.js';
import { recordActivity } from '../engine/activity.js';
import { guardBashCommand } from '../engine/claude-agent.js';
import { isCancelled, registerSession, unregisterSession } from '../engine/cancellation.js';
import type { StageDefinition } from '../presets/feature-dev.js';
import { outputTail, realProcDeps, type ProcDeps, type ProcResult } from './owner-commands.js';

/**
 * M59 테스트 관문 (test gate): the server runs the folder's tests itself.
 *
 * Tests used to reach the team only as a sentence in the prompt ("끝내기 전에
 * 돌려서 통과시키세요"), and a small task — one engineer, no QA, no review —
 * ended in "다 됐어요 ✅" without anything ever having run. Now:
 *
 * - baseline: before the team touches anything, run the tests once and write
 *   down whether they passed — so a test that was already broken is told
 *   apart from one the team broke;
 * - check: after the code stages, before QA / the tech lead see the work (and
 *   once more at the very end), run them again;
 * - a check that fails where the baseline passed sends the same engineer back
 *   ONCE with the failing output; still failing, and the task ends as
 *   needs-review with a plain reason — never as 완료.
 *
 * Detection and running are exported on their own (detectTestCommand,
 * runTestCommand) so anything else that wants to know "do this folder's tests
 * pass?" — an idle-time folder health check, say — runs exactly the same thing.
 *
 * Security: the same level as the folder's setup command — the owner's shell
 * runs project code in the task's own folder. Nothing from the task text or an
 * agent's output is ever spliced into the command; it comes from the owner's
 * settings or from the folder's own package.json / pytest config. The server's
 * own credentials and database path are taken out of the environment.
 */

// --- settings -----------------------------------------------------------------

/** How long one test run may take before it counts as a failure (AITEAM_TEST_GATE_TIMEOUT_MIN). */
export const DEFAULT_TEST_GATE_TIMEOUT_MS = 10 * 60_000;
/** How much of a test run's output is kept (and handed to the engineer who fixes it). */
export const TEST_GATE_OUTPUT_MAX_CHARS = 4000;

/** AITEAM_TEST_GATE=0 turns the whole gate off (no baseline, no checks). */
export function testGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AITEAM_TEST_GATE?.trim() !== '0';
}

export function testGateTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.AITEAM_TEST_GATE_TIMEOUT_MIN);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60_000) : DEFAULT_TEST_GATE_TIMEOUT_MS;
}

// --- detection ------------------------------------------------------------------

export interface DetectedTestCommand {
  command: string;
  source: TestCommandSource;
}

/** Just enough of the filesystem for detection — swappable in tests. */
export interface FolderReader {
  exists(path: string): boolean;
  isDir(path: string): boolean;
  /** File contents, or null when unreadable. */
  readText(path: string): string | null;
  /** Entry names, or [] when unreadable. */
  list(path: string): string[];
}

/** Config files are small; anything bigger is not worth reading for this. */
const MAX_CONFIG_BYTES = 512 * 1024;

export const realFolderReader: FolderReader = {
  exists: existsSync,
  isDir(path) {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  readText(path) {
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
      return readFileSync(path, 'utf8');
    } catch {
      return null;
    }
  },
  list(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
};

/**
 * A test script that tests nothing: npm's `echo "Error: no test specified" &&
 * exit 1` template, a bare echo, a no-op. Treated as "no tests", not as a
 * failing suite — otherwise every freshly `npm init`-ed folder would have a
 * baseline that is "broken".
 */
export function isPlaceholderTestScript(script: string): boolean {
  const s = script.trim();
  if (!s) return true;
  if (/no test specified/i.test(s)) return true;
  return /^(?:echo\b[^&|;]*|true|:|exit\s+\d+)$/.test(s);
}

type PackageManager = 'pnpm' | 'yarn' | 'npm';

/** The folder's package manager — exported for the idle-time health check's `typecheck` script. */
export function packageManagerOf(dir: string, pkg: Record<string, unknown>, fs: FolderReader): PackageManager {
  const declared = typeof pkg.packageManager === 'string' ? pkg.packageManager : '';
  if (declared.startsWith('pnpm@')) return 'pnpm';
  if (declared.startsWith('yarn@')) return 'yarn';
  if (declared.startsWith('npm@')) return 'npm';
  if (fs.exists(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.exists(join(dir, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function fromPackageJson(dir: string, fs: FolderReader): DetectedTestCommand | null {
  const raw = fs.readText(join(dir, 'package.json'));
  if (raw === null) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!pkg || typeof pkg !== 'object') return null;
  const scripts = (pkg as { scripts?: unknown }).scripts;
  const test = scripts && typeof scripts === 'object' ? (scripts as Record<string, unknown>).test : undefined;
  if (typeof test !== 'string' || isPlaceholderTestScript(test)) return null;
  return { command: `${packageManagerOf(dir, pkg as Record<string, unknown>, fs)} test`, source: 'package.json' };
}

const PY_TEST_FILE = /^(test_.+|.+_test)\.py$/;

function hasPytestConfig(dir: string, fs: FolderReader): boolean {
  if (fs.exists(join(dir, 'pytest.ini')) || fs.exists(join(dir, 'conftest.py'))) return true;
  const sections: Array<[string, RegExp]> = [
    ['pyproject.toml', /^\s*\[tool\.pytest/m],
    ['setup.cfg', /^\s*\[tool:pytest\]/m],
    ['tox.ini', /^\s*\[pytest\]/m],
  ];
  for (const [file, re] of sections) {
    const text = fs.readText(join(dir, file));
    if (text !== null && re.test(text)) return true;
  }
  for (const sub of ['tests', 'test']) {
    const path = join(dir, sub);
    if (fs.isDir(path) && fs.list(path).some((name) => PY_TEST_FILE.test(name))) return true;
  }
  return false;
}

function fromPytest(dir: string, fs: FolderReader): DetectedTestCommand | null {
  if (!hasPytestConfig(dir, fs)) return null;
  // A project venv knows the project's packages; a bare `pytest` on PATH may not.
  for (const venv of ['.venv', 'venv']) {
    if (fs.exists(join(dir, venv, 'bin', 'pytest'))) return { command: `${venv}/bin/pytest -q`, source: 'pytest' };
  }
  return { command: 'pytest -q', source: 'pytest' };
}

/**
 * Which command tests this folder: the owner's saved one, else package.json's
 * `test` script (run with the folder's package manager), else pytest when the
 * folder is set up for it. null = no tests here — the gate is skipped and that
 * is recorded as "테스트 없음", never as a failure.
 */
export function detectTestCommand(
  dir: string,
  savedCommand = '',
  fs: FolderReader = realFolderReader,
): DetectedTestCommand | null {
  const saved = savedCommand.trim();
  if (saved) return { command: saved, source: 'settings' };
  return fromPackageJson(dir, fs) ?? fromPytest(dir, fs);
}

/** Whether the team's agents may run `command` themselves (the unattended Bash guard). */
export function agentCanRunTestCommand(cwd: string, command: string): boolean {
  return guardBashCommand(cwd, command.trim()) === null;
}

// --- running ----------------------------------------------------------------------

/** Never handed to project code: the server's own keys and its live database. */
const STRIPPED_ENV = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'DB_PATH',
];

/** The environment a gate run gets: the server's minus its secrets, non-interactive, no colours. */
export function testGateEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of STRIPPED_ENV) delete out[key];
  out.CI = env.CI ?? '1';
  out.NO_COLOR = '1';
  out.FORCE_COLOR = '0';
  return out;
}

export interface TestRunResult {
  status: TestGateStatus;
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function isPytestCommand(command: string): boolean {
  return /(^|[\s/])pytest(\s|$)|-m\s+pytest\b/.test(command);
}

/**
 * passed / failed / timeout / error / none / cancelled, from how the process
 * ended. 126/127 are the shell's "can't execute" / "not found" — the command
 * never ran, which says nothing about the code. pytest's 5 is "no tests
 * collected".
 */
export function classifyTestRun(proc: ProcResult, aborted: boolean, command: string): TestGateStatus {
  if (aborted) return 'cancelled';
  if (proc.error) return 'error';
  if (proc.timedOut) return 'timeout';
  if (proc.code === 0) return 'passed';
  if (proc.code === 126 || proc.code === 127) return 'error';
  if (proc.code === 5 && isPytestCommand(command)) return 'none';
  return 'failed';
}

export interface RunTestOptions {
  deps?: ProcDeps;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

/** Runs one test command in `cwd` with the gate's environment and time limit. Never rejects. */
export async function runTestCommand(command: string, cwd: string, opts: RunTestOptions = {}): Promise<TestRunResult> {
  const deps = opts.deps ?? realProcDeps;
  const now = opts.now ?? Date.now;
  const started = now();
  const proc = await deps.runShell(command, cwd, opts.timeoutMs ?? testGateTimeoutMs(), {
    signal: opts.signal,
    env: testGateEnv(),
  });
  const durationMs = Math.max(0, now() - started);
  const status = classifyTestRun(proc, opts.signal?.aborted ?? false, command);
  let tail = outputTail(proc.output.replace(ANSI, ''), TEST_GATE_OUTPUT_MAX_CHARS);
  if (proc.error) tail = tail ? `${tail}\n(시작하지 못했어요: ${proc.error})` : `(시작하지 못했어요: ${proc.error})`;
  return { status, exitCode: proc.code, durationMs, outputTail: tail };
}

// --- the gate, for one run -----------------------------------------------------------

export interface GateContext {
  runId: string;
  /** The task's working folder (its worktree, when isolated) — the only place tests run. */
  cwd: string;
  /** The folder's saved test command, read when needed ('' = detect). */
  savedCommand: () => string;
  deps?: ProcDeps;
  reader?: FolderReader;
  timeoutMs?: number;
}

export interface TestMeasurement {
  command: string;
  source: TestCommandSource | null;
  result: TestRunResult;
}

const NO_TESTS: TestRunResult = { status: 'none', exitCode: null, durationMs: 0, outputTail: '' };

/**
 * Detects and runs the folder's tests once. Cancellable: a cancel request kills
 * the test process the same way it interrupts an agent session.
 */
export async function measureFolderTests(ctx: GateContext): Promise<TestMeasurement> {
  const detected = detectTestCommand(ctx.cwd, ctx.savedCommand(), ctx.reader);
  if (!detected) return { command: '', source: null, result: NO_TESTS };
  if (isCancelled(ctx.runId)) {
    return { ...detected, result: { status: 'cancelled', exitCode: null, durationMs: 0, outputTail: '' } };
  }

  recordActivity(
    { runId: ctx.runId, stage: 'test-gate', role: 'qa', cwd: ctx.cwd },
    { kind: 'run', target: `테스트 확인: ${detected.command}`.slice(0, 160) },
  );
  console.log(`[test-gate] run ${ctx.runId.slice(0, 8)}: ${detected.command} (${ctx.cwd})`);

  const abort = new AbortController();
  registerSession(ctx.runId, async () => abort.abort());
  try {
    const result = await runTestCommand(detected.command, ctx.cwd, {
      deps: ctx.deps,
      timeoutMs: ctx.timeoutMs,
      signal: abort.signal,
    });
    return { ...detected, result };
  } finally {
    unregisterSession(ctx.runId);
  }
}

/** Writes a measurement down. A cancelled one says nothing and is not kept. */
export function recordTestMeasurement(
  runId: string,
  kind: TestGateKind,
  m: TestMeasurement,
  headSha: string,
): TestGateRecord | null {
  if (m.result.status === 'cancelled') return null;
  return insertTestGateRun(runId, {
    kind,
    command: m.command,
    source: m.source,
    status: m.result.status,
    exitCode: m.result.exitCode,
    durationMs: m.result.durationMs,
    outputTail: m.result.outputTail,
    headSha,
  });
}

export interface GateState {
  baseline?: TestGateRecord;
  /** The newest record — the baseline itself when nothing was checked since. */
  latest?: TestGateRecord;
  verdict: TestGateVerdict | null;
  /** How many checks ran after the baseline. */
  checks: number;
}

/** Where a run's tests stand right now. */
export function gateState(runId: string): GateState {
  const records = listTestGateRuns(runId);
  const baseline = records.find((r) => r.kind === 'baseline');
  const latest = records.at(-1);
  return {
    baseline,
    latest,
    verdict: latest ? testGateVerdict(latest, baseline) : null,
    checks: records.filter((r) => r.kind === 'check').length,
  };
}

/** A result worth reusing for the same commit — not one that could come out differently on a second try. */
const CONCLUSIVE: ReadonlySet<TestGateStatus> = new Set<TestGateStatus>(['passed', 'failed', 'timeout', 'none']);

function reusableRecord(runId: string, headSha: string): TestGateRecord | undefined {
  return listTestGateRuns(runId)
    .filter((r) => r.headSha === headSha && CONCLUSIVE.has(r.status))
    .at(-1);
}

/** Stages that look at finished code — the gate runs before each of them. */
const GATE_BEFORE: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['test-result', 'security-review', 'review']);
/** Stages a preset plans to write code in. */
const PLANNED_CODE: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff']);
/** Code artifacts the engineer who caused a failure can be found by. */
const FIXABLE_CODE: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework']);

/** Whether this preset writes code at all — no code stage, no gate. */
export function presetWritesCode(stages: readonly StageDefinition[]): boolean {
  return stages.some((s) => PLANNED_CODE.has(s.produces));
}

/** The gate runs before stage `index` when it reviews code and every planned code stage is already behind it. */
export function isGateBoundary(stages: readonly StageDefinition[], index: number): boolean {
  const stage = stages[index];
  if (!stage || !GATE_BEFORE.has(stage.produces)) return false;
  return !stages.slice(index + 1).some((s) => PLANNED_CODE.has(s.produces));
}

type ArtifactMap = ReadonlyMap<ArtifactType, { payload: unknown }>;

/**
 * The one fix pass has been used (or is already queued) for this run. `extraPass`
 * = the owner's 다시 시도 granted one more (M61) — still one per invocation.
 */
export function testFixUsed(
  stages: readonly StageDefinition[],
  artifacts: ArtifactMap,
  extraPass = false,
): boolean {
  return stages.some((s) => s.produces === 'test-fix') || (artifacts.has('test-fix') && !extraPass);
}

/**
 * The fix pass: the engineer who last changed code goes back to it, with the
 * failing output in hand (rendered by renderTestFixPrompt). null when there is
 * no engineer to send.
 */
export function buildTestFixStage(
  stages: readonly StageDefinition[],
  upTo: number,
  artifacts: ArtifactMap,
): StageDefinition | null {
  const before = stages.slice(0, upTo);
  const changedFiles = (s: StageDefinition) =>
    ((artifacts.get(s.produces)?.payload as Partial<DiffPayload> | undefined)?.filesChanged?.length ?? 0) > 0;
  const engineer =
    [...before].reverse().find((s) => FIXABLE_CODE.has(s.produces) && changedFiles(s)) ??
    stages.find((s) => PLANNED_CODE.has(s.produces));
  if (!engineer) return null;
  const consumes = (['diff', 'ui-diff', 'rework', 'test-fix', 'test-result'] as const).filter((t) => artifacts.has(t));
  return {
    stage: engineer.stage,
    consumes: [...consumes],
    produces: 'test-fix',
    permissionMode: 'acceptEdits',
    maxTurns: 24,
    // A second pass (M61) is a new artifact next to the first, not a skip.
    ...(artifacts.has('test-fix') ? { rerun: true } : {}),
  };
}

export type GateStep = { kind: 'continue' } | { kind: 'cancelled' } | { kind: 'fix'; stage: StageDefinition };

/**
 * One gate checkpoint: test the current commit (or reuse a result already taken
 * for it), and when that broke tests that passed before the run, ask for the
 * one fix pass. The caller splices the returned stage in and comes back here
 * afterwards, which is what re-checks the fix.
 */
export async function testGateCheckpoint(p: {
  ctx: GateContext;
  headSha: string;
  stages: readonly StageDefinition[];
  upTo: number;
  artifacts: ArtifactMap;
}): Promise<GateStep> {
  const { ctx, headSha } = p;
  let record = reusableRecord(ctx.runId, headSha);
  if (!record) {
    const measured = await measureFolderTests(ctx);
    if (measured.result.status === 'cancelled') return { kind: 'cancelled' };
    record = recordTestMeasurement(ctx.runId, 'check', measured, headSha) ?? undefined;
    if (!record) return { kind: 'continue' };
  }
  const { baseline } = gateState(ctx.runId);
  if (testGateVerdict(record, baseline) !== 'regressed') return { kind: 'continue' };
  if (testFixUsed(p.stages, p.artifacts, hasRetryPass(ctx.runId, 'test-fix'))) return { kind: 'continue' };
  const fix = buildTestFixStage(p.stages, p.upTo, p.artifacts);
  if (!fix) return { kind: 'continue' };
  console.log(`[test-gate] 테스트가 깨졌어요 — "${fix.stage}"에게 고칠 기회 1회 (${record.command})`);
  return { kind: 'fix', stage: fix };
}

// --- what the team and the owner are told -----------------------------------------------

function exitWords(r: Pick<TestGateRecord, 'status' | 'exitCode' | 'durationMs'>): string {
  if (r.status === 'timeout') return `시간 안에 끝나지 않았어요, ${formatTestDuration(r.durationMs)}`;
  return `종료 코드 ${r.exitCode ?? '없음'}, ${formatTestDuration(r.durationMs)}`;
}

function fenced(tail: string, maxChars: number): string {
  const text = outputTail(tail, maxChars);
  return text ? `\n----- 출력 끝부분 -----\n${text}\n----- 끝 -----` : '';
}

export const TEST_FIX_HEADING = '## 서버가 돌린 테스트가 실패했어요 — 고쳐 주세요';

/** The fix pass's brief: what failed, that it passed before, and how not to "fix" it. */
export function renderTestFixPrompt(check: TestGateRecord, agentCanRun: boolean): string {
  const lines = [
    TEST_FIX_HEADING,
    `작업이 끝난 뒤 서버가 이 폴더에서 \`${check.command}\`를 직접 돌렸더니 실패했어요 (${exitWords(check)}). ` +
      '작업 전에는 통과하던 테스트예요 — 이번 변경이 깨뜨렸을 가능성이 커요.',
    '- 실패 원인을 찾아 고치세요. 테스트가 틀렸다는 확신이 있을 때만 테스트를 고치고, 그 이유를 보고에 적으세요.',
    '- 테스트를 지우거나, 건너뛰게(skip) 하거나, 단정을 약하게 만들어서 통과시키지 마세요.',
    agentCanRun
      ? '- 고친 뒤 같은 명령을 직접 돌려 통과하는지 확인하세요.'
      : '- 이 명령은 팀원이 직접 돌릴 수 없는 형태예요. 관련 테스트를 허용된 단순 명령으로 돌려 확인하세요.',
    '- 고칠 기회는 이번 한 번이에요. 끝나면 서버가 같은 명령을 다시 돌려 보고, 그래도 실패하면 오너에게 확인을 부탁해요.',
  ];
  return lines.join('\n') + fenced(check.outputTail, TEST_GATE_OUTPUT_MAX_CHARS);
}

export const TEST_GATE_HEADING = '## 서버가 직접 돌린 테스트';

/** What QA and the tech lead are told about the server's own test run. '' when there is nothing to say. */
export function renderTestGateForReviewer(state: GateState, fixTried: boolean): string {
  const { latest, verdict } = state;
  if (!latest || !verdict) return '';
  const cmd = latest.command ? `\`${latest.command}\`` : '';
  let body: string;
  switch (verdict) {
    case 'passed':
      body =
        `${cmd} → 통과 (${formatTestDuration(latest.durationMs)}).` +
        (fixTried ? ' 처음엔 실패해서 엔지니어가 한 번 고친 뒤 통과했어요.' : '') +
        ' 같은 명령을 다시 돌릴 필요는 없어요 — 판정 근거로 쓰세요.';
      break;
    case 'regressed':
      body =
        `${cmd} → 실패 (${exitWords(latest)}). 작업 전에는 통과했어요 — 이번 변경이 테스트를 깨뜨렸어요.` +
        (fixTried ? ' 엔지니어가 한 번 고쳤지만 여전히 실패해요.' : '') +
        ' 이 상태로는 승인하지 마세요.' +
        fenced(latest.outputTail, 1500);
      break;
    case 'already-broken':
      body =
        `${cmd} → 실패. 작업 전에도 같은 명령이 실패했어요 — 원래부터 깨져 있던 테스트예요. ` +
        '이번 변경 탓으로 단정하지 말고, 새로 깨진 것이 있는지만 보세요.' +
        fenced(latest.outputTail, 800);
      break;
    case 'unknown-baseline':
      body =
        `${cmd} → 실패 (${exitWords(latest)}). 작업 전 결과가 없어 이번 변경 탓인지는 알 수 없어요.` +
        fenced(latest.outputTail, 1200);
      break;
    case 'not-run':
      body = `${cmd}를 돌리지 못했어요 (명령이 없거나 실행할 수 없어요). 테스트 결과 없이 판단해야 해요.`;
      break;
    case 'none':
      body = '이 폴더에서 테스트 명령을 찾지 못해 서버 확인은 건너뛰었어요.';
      break;
  }
  return `${TEST_GATE_HEADING}\n${body}`;
}

/** The needs-review reason when the run's tests ended broken. */
export function testGateBlockReason(state: GateState, fixTried: boolean): string {
  const latest = state.latest;
  const cmd = latest?.command ? ` (\`${latest.command}\`, ${latest.status === 'timeout' ? '시간 초과' : `종료 코드 ${latest.exitCode ?? '없음'}`})` : '';
  return (
    `서버가 돌린 테스트가 통과하지 않아요${cmd} — 작업 전에는 통과했어요. ` +
    (fixTried ? '한 번 고치게 했지만 여전히 실패해요. ' : '') +
    "'진행' 탭에서 출력 끝부분을 확인해 주세요."
  );
}

// --- skipping a review session on a small change ----------------------------------------

/** Changed lines at or below which a verification session is skipped outright (no tests needed). */
export const SMALL_CHANGE_LINES = 25;
/** With the server's own test run passing, the tech lead's review is skipped up to this many lines. */
export const SMALL_CHANGE_WITH_TESTS_LINES = 40;

/** Changed (+/−) lines across patches, not counting the ---/+++ file headers. */
export function countChangedLines(patches: readonly string[]): number {
  return patches
    .join('\n')
    .split('\n')
    .filter((l) => /^\+(?!\+\+)|^-(?!--)/.test(l)).length;
}

/** The security engineer flagged something (its one-line summary is 보완 필요 / 치명적 결함). */
export function securityFlagged(summary: string | null | undefined): boolean {
  const text = (summary ?? '').trim();
  if (!text || text.startsWith('자동')) return false;
  return /보완\s*필요|치명/.test(text.slice(0, 400));
}

export interface AutoSkipInput {
  produces: ArtifactType;
  /** The run has produced code at all. */
  hasCode: boolean;
  changedLines: number;
  /** Where the server's tests stand, when the gate is on. */
  gate: { verdict: TestGateVerdict | null; command: string } | null;
  securityConcern: boolean;
}

const SKIP_LABEL: Partial<Record<ArtifactType, string>> = {
  review: '리뷰',
  'security-review': '보안 점검',
  'test-result': 'QA',
};

/**
 * Quota saver, one place for it: whether a verification session (QA, security,
 * the tech lead) can be skipped, and the summary that stands in for it. A
 * session costs a full agentic context even on a four-line change. Never when
 * the server's tests broke — then a person has to look. The tech lead also
 * never on a change the security engineer flagged.
 */
export function autoSkipSummary(input: AutoSkipInput): string | null {
  const label = SKIP_LABEL[input.produces];
  if (!label || !input.hasCode) return null;
  const { changedLines } = input;
  // No code changed at all: a security review of an empty diff has nothing to
  // attack. QA and the lead still run — "it was already done" is a claim
  // someone should check.
  if (changedLines === 0) {
    return input.produces === 'security-review' ? '자동 통과: 바뀐 코드가 없어 보안 점검 세션을 생략했어요 (토큰 절약).' : null;
  }
  const broke = input.gate?.verdict === 'regressed';
  if (broke && input.produces !== 'security-review') return null;
  if (input.produces === 'review' && input.securityConcern) return null;
  if (
    input.produces === 'review' &&
    input.gate?.verdict === 'passed' &&
    changedLines <= SMALL_CHANGE_WITH_TESTS_LINES
  ) {
    return (
      `자동 승인: 서버가 돌린 테스트(\`${input.gate.command}\`)가 통과했고 변경이 ${changedLines}줄로 작아 ` +
      '리뷰 세션을 생략했어요 (토큰 절약). git 커밋에서 직접 확인 가능.'
    );
  }
  if (changedLines <= SMALL_CHANGE_LINES) {
    return `자동 승인: 변경이 ${changedLines}줄로 작아 ${label} 세션을 생략했어요 (토큰 절약). git 커밋에서 직접 확인 가능.`;
  }
  return null;
}
