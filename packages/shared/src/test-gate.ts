/**
 * M59 테스트 관문 — shared by the server and the dashboard.
 *
 * The server runs the folder's tests itself: once before the team touches
 * anything (the baseline) and again after the code stages (a check). "다 됐어요"
 * then means the tests actually pass, not that an agent said they did — and a
 * test that was already broken before the run is told apart from one the team
 * just broke. M62 does the same for the folder's `typecheck` script, kept apart
 * from the tests so a broken one of either never hides the other.
 */

export const TEST_GATE_STATUSES = ['passed', 'failed', 'timeout', 'error', 'none', 'cancelled'] as const;
/**
 * passed/failed/timeout = the command ran (exit 0 / non-zero / too slow);
 * error = it could not be run at all (not installed, not executable);
 * none = this folder has no test command; cancelled = the owner stopped the run.
 */
export type TestGateStatus = (typeof TEST_GATE_STATUSES)[number];

/** What was run: the folder's tests, or (M62) its `typecheck` script. */
export type GateSubject = 'test' | 'typecheck';

/** 'baseline' = before the team started, 'check' = after code changed. */
export type TestGateKind = 'baseline' | 'check';

/** Where the command came from: the owner's folder settings, or found in the folder. */
export type TestCommandSource = 'settings' | 'package.json' | 'pytest';

/**
 * One server-side test or type check run.
 * GET /api/runs/:id/test-gate → { records: TestGateRecord[] } (both subjects, oldest first).
 */
export interface TestGateRecord {
  id: number;
  /** Absent = 'test'. */
  subject?: GateSubject;
  kind: TestGateKind;
  /** '' when status is 'none'. */
  command: string;
  source: TestCommandSource | null;
  status: TestGateStatus;
  exitCode: number | null;
  durationMs: number;
  /** The last few thousand characters of the output. */
  outputTail: string;
  /** The commit the tests ran against. */
  headSha: string;
  createdAt: string;
}

/**
 * What a run's tests say about the team's work, against the baseline.
 * Only 'regressed' stops a task from counting as done.
 */
export type TestGateVerdict =
  /** The tests pass. */
  | 'passed'
  /**
   * They passed (or did not exist) before the team started, and fail now — or
   * passed before and can no longer be run at all (M62).
   */
  | 'regressed'
  /** They failed before the team touched anything, too. */
  | 'already-broken'
  /** Failing now, but there is nothing to compare with (no or unusable baseline). */
  | 'unknown-baseline'
  /** The command could not be run, so this says nothing either way. */
  | 'not-run'
  /** No test command for this folder. */
  | 'none';

function ran(status: TestGateStatus): boolean {
  return status === 'passed' || status === 'failed' || status === 'timeout';
}

/**
 * M62: it passed before the team started and now there is nothing to run, or it
 * cannot be run (script deleted or emptied, tool broken). Not "no tests".
 */
export function gateDisappeared(check: Pick<TestGateRecord, 'status'>, baseline?: Pick<TestGateRecord, 'status'>): boolean {
  return baseline?.status === 'passed' && (check.status === 'none' || check.status === 'error');
}

/**
 * M62: a failed check that passed when the same command was run again on the
 * same commit — a flaky test, not a broken one. `records` = one subject's runs.
 */
export function isFlakyFailure(record: TestGateRecord, records: readonly TestGateRecord[]): boolean {
  if (record.kind !== 'check' || record.status !== 'failed') return false;
  return records.some(
    (r) => r.id > record.id && r.status === 'passed' && r.headSha === record.headSha && r.command === record.command,
  );
}

/** How `check` compares with the run's `baseline` (undefined = no baseline was taken). */
export function testGateVerdict(check: Pick<TestGateRecord, 'status'>, baseline?: Pick<TestGateRecord, 'status'>): TestGateVerdict {
  if (check.status === 'passed') return 'passed';
  if (gateDisappeared(check, baseline)) return 'regressed';
  if (check.status === 'none') return 'none';
  if (!ran(check.status)) return 'not-run';
  // failed or timed out
  if (!baseline) return 'unknown-baseline';
  if (baseline.status === 'passed' || baseline.status === 'none') return 'regressed';
  if (baseline.status === 'failed' || baseline.status === 'timeout') return 'already-broken';
  return 'unknown-baseline';
}

/** Short Korean label for a verdict, for the progress tab and messages. */
export const TEST_GATE_VERDICT_KO: Record<TestGateVerdict, string> = {
  passed: '테스트 통과',
  regressed: '테스트 실패',
  'already-broken': '원래부터 깨져 있던 테스트',
  'unknown-baseline': '테스트 실패 (작업 전 상태는 몰라요)',
  'not-run': '테스트를 돌리지 못했어요',
  none: '테스트 없음',
};

/** "12초", "3분 5초" — how long a test run took. */
export function formatTestDuration(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  if (secs < 60) return `${secs}초`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return s === 0 ? `${m}분` : `${m}분 ${s}초`;
}
