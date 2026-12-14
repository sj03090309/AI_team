import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  formatTestDuration,
  gateDisappeared,
  isFlakyFailure,
  testGateVerdict,
  type ArtifactType,
  type DiffPayload,
  type GateSubject,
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
import { isAutoSkipped, parseSecurityLabel, type SummaryPayload } from './verdicts.js';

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
 * M62 closes the ways around it: tests that passed before and can no longer be
 * run count as broken; a failure is run once more before anyone is sent to fix
 * it (a flaky test costs no tokens); and the folder's `typecheck` script goes
 * through the same baseline → check → one fix, recorded apart from the tests.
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

/** The folder's package manager, when package.json has a real script of that name; null otherwise. */
function managerWithScript(dir: string, name: 'test' | 'typecheck', fs: FolderReader): PackageManager | null {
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
  const script = scripts && typeof scripts === 'object' ? (scripts as Record<string, unknown>)[name] : undefined;
  if (typeof script !== 'string' || isPlaceholderTestScript(script)) return null;
  return packageManagerOf(dir, pkg as Record<string, unknown>, fs);
}

function fromPackageJson(dir: string, fs: FolderReader): DetectedTestCommand | null {
  const manager = managerWithScript(dir, 'test', fs);
  return manager ? { command: `${manager} test`, source: 'package.json' } : null;
}

/** `<package manager> run typecheck` when package.json has a real `typecheck` script; null otherwise. */
export function detectTypecheckCommand(dir: string, fs: FolderReader = realFolderReader): string | null {
  const manager = managerWithScript(dir, 'typecheck', fs);
  return manager ? `${manager} run typecheck` : null;
}

/**
 * package.json asks for packages and nothing is installed — the usual reason
 * tests do not pass in a fresh working folder. Yarn PnP installs without
 * node_modules, so its loader file counts as installed.
 */
export function dependenciesNotInstalled(dir: string, fs: FolderReader = realFolderReader): boolean {
  if (fs.exists(join(dir, 'node_modules')) || fs.exists(join(dir, '.pnp.cjs'))) return false;
  const raw = fs.readText(join(dir, 'package.json'));
  if (raw === null) return false;
  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch {
    return false; // a broken package.json fails the tests on its own
  }
  const manifest = pkg as { dependencies?: unknown; devDependencies?: unknown } | null;
  return [manifest?.dependencies, manifest?.devDependencies].some(
    (deps) => typeof deps === 'object' && deps !== null && Object.keys(deps).length > 0,
  );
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
  subject: GateSubject;
  command: string;
  source: TestCommandSource | null;
  result: TestRunResult;
}

const NO_TESTS: TestRunResult = { status: 'none', exitCode: null, durationMs: 0, outputTail: '' };

const SUBJECT_KO: Record<GateSubject, string> = { test: '테스트', typecheck: '타입 검사' };

/** Runs what was detected, once. A cancel request kills the process the same way it interrupts an agent session. */
async function measure(
  ctx: GateContext,
  subject: GateSubject,
  detected: DetectedTestCommand | null,
): Promise<TestMeasurement> {
  if (!detected) return { subject, command: '', source: null, result: NO_TESTS };
  if (isCancelled(ctx.runId)) {
    return { subject, ...detected, result: { status: 'cancelled', exitCode: null, durationMs: 0, outputTail: '' } };
  }

  recordActivity(
    { runId: ctx.runId, stage: 'test-gate', role: 'qa', cwd: ctx.cwd },
    { kind: 'run', target: `${SUBJECT_KO[subject]} 확인: ${detected.command}`.slice(0, 160) },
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
    return { subject, ...detected, result };
  } finally {
    unregisterSession(ctx.runId);
  }
}

/** Detects and runs the folder's tests once. `baseline` = what this is being compared with, on a check. */
export function measureFolderTests(
  ctx: GateContext,
  baseline?: Pick<TestGateRecord, 'status' | 'source'>,
): Promise<TestMeasurement> {
  let detected = detectTestCommand(ctx.cwd, ctx.savedCommand(), ctx.reader);
  // M62: package.json's tests passed and its test script is gone — a pytest run
  // that happens to be there is not the same tests.
  if (baseline?.status === 'passed' && baseline.source === 'package.json' && detected?.source === 'pytest') {
    detected = null;
  }
  return measure(ctx, 'test', detected);
}

/** Detects and runs the folder's `typecheck` script once. */
export function measureFolderTypecheck(ctx: GateContext): Promise<TestMeasurement> {
  const command = detectTypecheckCommand(ctx.cwd, ctx.reader);
  return measure(ctx, 'typecheck', command ? { command, source: 'package.json' } : null);
}

/**
 * Writes a measurement down. A cancelled one says nothing and is not kept, and
 * neither is a folder that had no type check to begin with — that is what keeps
 * later checkpoints from looking for one.
 */
export function recordTestMeasurement(
  runId: string,
  kind: TestGateKind,
  m: TestMeasurement,
  headSha: string,
): TestGateRecord | null {
  if (m.result.status === 'cancelled') return null;
  if (m.subject === 'typecheck' && kind === 'baseline' && m.result.status === 'none') return null;
  return insertTestGateRun(runId, {
    subject: m.subject,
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
  /** M62: a check failed and then passed on the same commit — 흔들리는 테스트. */
  flaky: boolean;
  /** M62: some check (flaky ones aside) found this broken against the baseline. */
  brokeBefore: boolean;
}

function stateOf(runId: string, subject: GateSubject): GateState {
  const records = listTestGateRuns(runId, subject);
  const baseline = records.find((r) => r.kind === 'baseline');
  const latest = records.at(-1);
  const checks = records.filter((r) => r.kind === 'check');
  return {
    baseline,
    latest,
    verdict: latest ? testGateVerdict(latest, baseline) : null,
    checks: checks.length,
    flaky: records.some((r) => isFlakyFailure(r, records)),
    brokeBefore: checks.some((r) => testGateVerdict(r, baseline) === 'regressed' && !isFlakyFailure(r, records)),
  };
}

/** Where a run's tests stand right now. */
export function gateState(runId: string): GateState {
  return stateOf(runId, 'test');
}

/** The same for its type check. verdict null = the folder had none (nothing is recorded). */
export function typecheckState(runId: string): GateState {
  return stateOf(runId, 'typecheck');
}

/** Either of the server's checks ended broken: the run is not done. */
export function serverCheckBroken(runId: string): boolean {
  return gateState(runId).verdict === 'regressed' || typecheckState(runId).verdict === 'regressed';
}

/** A result worth reusing for the same commit — not one that could come out differently on a second try. */
const CONCLUSIVE: ReadonlySet<TestGateStatus> = new Set<TestGateStatus>(['passed', 'failed', 'timeout', 'none']);

function reusableRecord(runId: string, headSha: string, subject: GateSubject): TestGateRecord | undefined {
  return listTestGateRuns(runId, subject)
    .filter((r) => r.headSha === headSha && CONCLUSIVE.has(r.status))
    .at(-1);
}

/**
 * This commit's result for one subject: the one already taken, else a fresh
 * run. null = cancelled. A test that passed before and fails now is run once
 * more (M62) — timeouts are not, that would be another full wait.
 */
async function checkCommit(ctx: GateContext, headSha: string, subject: GateSubject): Promise<TestGateRecord | null> {
  const { baseline } = stateOf(ctx.runId, subject);
  const run = async () => {
    const measured = subject === 'test' ? await measureFolderTests(ctx, baseline) : await measureFolderTypecheck(ctx);
    return recordTestMeasurement(ctx.runId, 'check', measured, headSha);
  };
  const record = reusableRecord(ctx.runId, headSha, subject) ?? (await run());
  if (subject !== 'test' || record?.status !== 'failed' || baseline?.status !== 'passed') return record;
  const failures = listTestGateRuns(ctx.runId, subject).filter(
    (r) => r.kind === 'check' && r.status === 'failed' && r.headSha === headSha && r.command === record.command,
  );
  if (failures.length > 1) return record; // already confirmed
  console.log(`[test-gate] 작업 전엔 통과했는데 실패했어요 — 흔들리는 테스트인지 한 번 더 돌려요 (${record.command})`);
  return run();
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
 * One gate checkpoint: test (and type check) the current commit, or reuse what
 * was already taken for it, and when that broke something that passed before
 * the run, ask for the one fix pass. The caller splices the returned stage in
 * and comes back here afterwards, which is what re-checks the fix.
 */
export async function testGateCheckpoint(p: {
  ctx: GateContext;
  headSha: string;
  stages: readonly StageDefinition[];
  upTo: number;
  artifacts: ArtifactMap;
}): Promise<GateStep> {
  const { ctx, headSha } = p;
  const tests = await checkCommit(ctx, headSha, 'test');
  if (!tests) return { kind: 'cancelled' };
  const records = [tests];
  // Only a folder that had a type check before the team started has one to compare.
  if (typecheckState(ctx.runId).baseline) {
    const types = await checkCommit(ctx, headSha, 'typecheck');
    if (!types) return { kind: 'cancelled' };
    records.push(types);
  }
  const broken = records.filter(
    (r) => testGateVerdict(r, stateOf(ctx.runId, r.subject ?? 'test').baseline) === 'regressed',
  );
  if (broken.length === 0) return { kind: 'continue' };
  if (testFixUsed(p.stages, p.artifacts, hasRetryPass(ctx.runId, 'test-fix'))) return { kind: 'continue' };
  const fix = buildTestFixStage(p.stages, p.upTo, p.artifacts);
  if (!fix) return { kind: 'continue' };
  const what = broken.map((r) => SUBJECT_KO[r.subject ?? 'test']).join('·');
  console.log(`[test-gate] ${what}가 깨졌어요 — "${fix.stage}"에게 고칠 기회 1회`);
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
export const TYPECHECK_FIX_HEADING = '## 서버가 돌린 타입 검사가 실패했어요 — 고쳐 주세요';

/** How not to "fix" it. `막힘:` is the honest way out, instead of forcing a pass. */
const FIX_RULES: Record<GateSubject, string[]> = {
  test: [
    '- 실패 원인을 찾아 고치세요. 이번 작업으로 동작이 달라진 게 맞아서 테스트를 바꿨다면 그 이유를 보고에 적으세요.',
    '- 테스트를 지우거나, 건너뛰게(skip) 하거나, 단정을 약하게 만들어서 통과시키지 마세요.',
    '- 억지로 통과시키지 말고, 고칠 수 없거나 테스트가 틀렸으면 `막힘: 이유` 한 줄을 남기세요.',
  ],
  typecheck: [
    '- 타입 오류의 원인을 찾아 코드를 고치세요.',
    '- any, 무시 주석(@ts-ignore 등), 검사 설정 완화로 오류를 덮지 마세요.',
    '- 억지로 통과시키지 말고, 고칠 수 없거나 검사 설정이 틀렸으면 `막힘: 이유` 한 줄을 남기세요.',
  ],
};

/** The fix pass's brief: what failed, that it passed before, and how not to "fix" it. */
export function renderTestFixPrompt(check: TestGateRecord, agentCanRun: boolean, baseline?: TestGateRecord): string {
  const subject = check.subject ?? 'test';
  const what = SUBJECT_KO[subject];
  // M62: gone rather than failing — the command to get back to is the one from before.
  const gone = baseline && gateDisappeared(check, baseline) ? baseline : null;
  const intro = gone
    ? `작업 전에는 서버가 \`${gone.command}\`를 돌려 통과했는데, 작업이 끝난 뒤에는 실행되지 않아요 ` +
      `(${check.status === 'none' ? '돌릴 명령을 더는 찾지 못해요' : exitWords(check)}). ` +
      '스크립트나 설정을 지웠거나 바꿨는지, 필요한 도구가 깨졌는지 확인해서 작업 전처럼 돌아가게 하세요.'
    : `작업이 끝난 뒤 서버가 이 폴더에서 \`${check.command}\`를 직접 돌렸더니 실패했어요 (${exitWords(check)}). ` +
      `작업 전에는 통과하던 ${what}예요 — 이번 변경이 깨뜨렸을 가능성이 커요.`;
  const lines = [
    subject === 'typecheck' ? TYPECHECK_FIX_HEADING : TEST_FIX_HEADING,
    intro,
    ...FIX_RULES[subject],
    agentCanRun
      ? '- 고친 뒤 같은 명령을 직접 돌려 통과하는지 확인하세요.'
      : `- 이 명령은 팀원이 직접 돌릴 수 없는 형태예요. 관련 ${what}를 허용된 단순 명령으로 돌려 확인하세요.`,
    '- 고칠 기회는 이번 한 번이에요. 끝나면 서버가 같은 명령을 다시 돌려 보고, 그래도 실패하면 오너에게 확인을 부탁해요.',
  ];
  return lines.join('\n') + fenced(check.outputTail, TEST_GATE_OUTPUT_MAX_CHARS);
}

/** The whole brief for the one fix pass: every server check the run broke. '' when none did. */
export function renderGateFixPrompt(states: readonly GateState[], agentCanRun: (command: string) => boolean): string {
  return states
    .flatMap(({ latest, baseline, verdict }) => {
      if (!latest || verdict !== 'regressed') return [];
      const command = latest.command || baseline?.command || '';
      return [renderTestFixPrompt(latest, agentCanRun(command), baseline)];
    })
    .join('\n\n');
}

export const TEST_GATE_HEADING = '## 서버가 직접 돌린 테스트';

function testsForReviewer(state: GateState, fixTried: boolean): string {
  const { latest, baseline, verdict } = state;
  if (!latest || !verdict) return '';
  const cmd = latest.command ? `\`${latest.command}\`` : '';
  switch (verdict) {
    case 'passed':
      return (
        `${cmd} → 통과 (${formatTestDuration(latest.durationMs)}).` +
        (fixTried && state.brokeBefore ? ' 처음엔 실패해서 엔지니어가 한 번 고친 뒤 통과했어요.' : '') +
        (state.flaky ? ' 한 번은 실패했다가 다시 돌리니 통과했어요 — 흔들리는 테스트예요.' : '') +
        ' 같은 명령을 다시 돌릴 필요는 없어요 — 판정 근거로 쓰세요.'
      );
    case 'regressed':
      return (
        (baseline && gateDisappeared(latest, baseline)
          ? `\`${baseline.command}\` → 이제 실행되지 않아요. 작업 전에는 통과했어요 — 이번 변경이 테스트를 없앴거나 못 돌게 만들었어요.`
          : `${cmd} → 실패 (${exitWords(latest)}). 작업 전에는 통과했어요 — 이번 변경이 테스트를 깨뜨렸어요.`) +
        (fixTried ? ' 엔지니어가 한 번 고쳤지만 여전히 실패해요.' : '') +
        ' 이 상태로는 승인하지 마세요.' +
        fenced(latest.outputTail, 1500)
      );
    case 'already-broken':
      return (
        `${cmd} → 실패. 작업 전에도 같은 명령이 실패했어요 — 원래부터 깨져 있던 테스트예요. ` +
        '이번 변경 탓으로 단정하지 말고, 새로 깨진 것이 있는지만 보세요.' +
        fenced(latest.outputTail, 800)
      );
    case 'unknown-baseline':
      return (
        `${cmd} → 실패 (${exitWords(latest)}). 작업 전 결과가 없어 이번 변경 탓인지는 알 수 없어요.` +
        fenced(latest.outputTail, 1200)
      );
    case 'not-run':
      return `${cmd}를 돌리지 못했어요 (명령이 없거나 실행할 수 없어요). 테스트 결과 없이 판단해야 해요.`;
    case 'none':
      return '이 폴더에서 테스트 명령을 찾지 못해 서버 확인은 건너뛰었어요.';
  }
}

function typecheckForReviewer(state: GateState, fixTried: boolean): string {
  const { latest, baseline, verdict } = state;
  if (!latest || !verdict) return '';
  const name = `타입 검사 \`${latest.command || baseline?.command || ''}\``;
  switch (verdict) {
    case 'passed':
      return `${name} → 통과.${fixTried && state.brokeBefore ? ' 처음엔 실패해서 엔지니어가 고친 뒤 통과했어요.' : ''}`;
    case 'regressed':
      return (
        `${name} → ${baseline && gateDisappeared(latest, baseline) ? '이제 실행되지 않아요' : `실패 (${exitWords(latest)})`}. ` +
        '작업 전에는 통과했어요 — 이번 변경 탓이에요. 이 상태로는 승인하지 마세요.' +
        fenced(latest.outputTail, 1000)
      );
    case 'already-broken':
      return `${name} → 실패. 작업 전에도 실패했어요 — 새로 생긴 오류가 있는지만 보세요.${fenced(latest.outputTail, 600)}`;
    case 'unknown-baseline':
      return `${name} → 실패. 작업 전 결과가 없어 이번 변경 탓인지는 알 수 없어요.${fenced(latest.outputTail, 800)}`;
    case 'not-run':
      return `${name}를 돌리지 못했어요.`;
    case 'none':
      return '';
  }
}

/** What QA and the tech lead are told about the server's own checks. '' when there is nothing to say. */
export function renderTestGateForReviewer(state: GateState, fixTried: boolean, typecheck?: GateState): string {
  const body = [testsForReviewer(state, fixTried), typecheck ? typecheckForReviewer(typecheck, fixTried) : '']
    .filter(Boolean)
    .join('\n');
  return body ? `${TEST_GATE_HEADING}\n${body}` : '';
}

/** One broken check in the owner's words. '' when this one is not broken. */
function brokenWords(state: GateState, subject: GateSubject): string {
  const { latest, baseline, verdict } = state;
  if (!latest || verdict !== 'regressed') return '';
  const what = SUBJECT_KO[subject];
  if (baseline && gateDisappeared(latest, baseline)) {
    return `작업 전에 통과하던 ${what}가 이제 실행되지 않아요 (작업 전 명령 \`${baseline.command}\`). `;
  }
  const how = latest.status === 'timeout' ? '시간 초과' : `종료 코드 ${latest.exitCode ?? '없음'}`;
  return `서버가 돌린 ${what}가 통과하지 않아요 (\`${latest.command}\`, ${how}) — 작업 전에는 통과했어요. `;
}

/** The needs-review reason when the run's tests or type check ended broken. */
export function testGateBlockReason(state: GateState, fixTried: boolean, typecheck?: GateState): string {
  return (
    brokenWords(state, 'test') +
    (typecheck ? brokenWords(typecheck, 'typecheck') : '') +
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

/**
 * The security engineer flagged something: the first line carrying one of its
 * three summaries (verdicts.parseSecurityLabel) says 보완 필요 / 치명적 결함.
 * `payload` = the security-review artifact's.
 */
export function securityFlagged(payload: SummaryPayload): boolean {
  if (isAutoSkipped(payload)) return false;
  const text = payload?.summary ?? '';
  const label = parseSecurityLabel(text);
  if (label) return label === 'flagged';
  // None of the three was used: a severity marker near the top still counts.
  return /치명/.test(text.slice(0, 400));
}

export interface AutoSkipInput {
  produces: ArtifactType;
  /** The run has produced code at all. */
  hasCode: boolean;
  changedLines: number;
  /** Where the server's tests stand, when the gate is on. */
  gate: { verdict: TestGateVerdict | null; command: string } | null;
  securityConcern: boolean;
  /** M62: the type check passed before the team started and does not now. */
  typecheckBroke?: boolean;
  /** M62: the tech lead looking again after a rework — the fix is what needs eyes. */
  reReview?: boolean;
  /** M62: QA reported a failure. */
  qaFailed?: boolean;
  /** M62: the change itself looks like it dodged a check. */
  integrityConcern?: boolean;
  /** M62: the change could not be checked at all — "nothing found" means nothing. */
  changesUnchecked?: boolean;
  /** M62: an engineer ran out of turns, so the job may be half done. */
  turnLimit?: boolean;
}

/** Test results that prove nothing about the change — the tech lead has to look. */
const UNPROVEN: ReadonlySet<TestGateVerdict> = new Set<TestGateVerdict>([
  'regressed',
  'already-broken',
  'unknown-baseline',
  'not-run',
]);

const SKIP_LABEL: Partial<Record<ArtifactType, string>> = {
  review: '리뷰',
  'security-review': '보안 점검',
  'test-result': 'QA',
};

/**
 * Quota saver, one place for it: whether a verification session (QA, security,
 * the tech lead) can be skipped, and the summary that stands in for it. A
 * session costs a full agentic context even on a four-line change. Never when
 * the server's tests or type check broke — then a person has to look. The tech
 * lead also never on a change the security engineer flagged, on a re-review,
 * on work cut off by the turn limit, on a change that could not be checked, or
 * when the tests prove nothing (M62).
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
  const broke = input.gate?.verdict === 'regressed' || input.typecheckBroke === true;
  if (broke && input.produces !== 'security-review') return null;
  if (input.produces === 'review') {
    if (input.securityConcern || input.reReview || input.qaFailed || input.integrityConcern) return null;
    if (input.changesUnchecked || input.turnLimit) return null;
    if (input.gate?.verdict && UNPROVEN.has(input.gate.verdict)) return null;
  }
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
