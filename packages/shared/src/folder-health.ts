import type { TestGateStatus } from './test-gate.js';

/**
 * M59 놀 때 폴더 건강검진 — shared by the server and the dashboard.
 *
 * When the queue is empty, the server takes one of the owner's folders at a
 * time and runs its tests (and its `typecheck` script, when it has one) itself
 * — no model call, zero tokens. Only what is broken becomes a suggestion in
 * the backlog; a later check that passes closes that suggestion again.
 */

/** The backlog `source` of a suggestion the health check filed. */
export const FOLDER_HEALTH_SOURCE = 'health';

export const FOLDER_HEALTH_KINDS = ['test', 'typecheck'] as const;
export type FolderHealthKind = (typeof FOLDER_HEALTH_KINDS)[number];

/**
 * One folder's last check, all kinds together:
 * broken = a command ran and failed (or never finished); passed = something
 * ran and nothing broke; error = nothing could be run at all; none = the
 * folder has nothing to run.
 */
export type FolderHealthStatus = 'passed' | 'broken' | 'error' | 'none';

export interface FolderHealthCheck {
  kind: FolderHealthKind;
  command: string;
  /** passed / failed / timeout / error — never cancelled (a cancelled check is not kept). */
  status: TestGateStatus;
  exitCode: number | null;
  durationMs: number;
  /** The last part of the output (a few thousand characters). */
  outputTail: string;
}

/** The last finished check of one folder. GET /api/workspace-settings carries it as `health`. */
export interface FolderHealthSummary {
  status: FolderHealthStatus;
  checkedAt: string;
  /** The commit that was checked. */
  headSha: string;
  /** e.g. "검사하면서 파일이 바뀌었어요" — '' when there is nothing to add. */
  note: string;
  checks: FolderHealthCheck[];
}

/** Broken beats everything; anything that passed beats a command that could not run. */
export function folderHealthStatusOf(checks: readonly Pick<FolderHealthCheck, 'status'>[]): FolderHealthStatus {
  if (checks.some((c) => c.status === 'failed' || c.status === 'timeout')) return 'broken';
  if (checks.some((c) => c.status === 'passed')) return 'passed';
  if (checks.some((c) => c.status === 'error')) return 'error';
  return 'none';
}

export const FOLDER_HEALTH_STATUS_KO: Record<FolderHealthStatus, string> = {
  passed: '통과',
  broken: '깨짐',
  error: '검사 못 함',
  none: '검사할 것 없음',
};

export const FOLDER_HEALTH_KIND_KO: Record<FolderHealthKind, string> = {
  test: '테스트',
  typecheck: '타입 검사',
};
