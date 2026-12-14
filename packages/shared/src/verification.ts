/**
 * M62 검증 기록: what was actually checked before a task was called done.
 *
 * The server builds it from facts it already has (its own test runs, the
 * verdict lines, the diff) — no model call. A task used to say "다 됐어요"
 * whether the work had been proven or merely not disproven; this is where the
 * difference is written down for the owner.
 */

/**
 * - `verified`: the server's own tests passed and nothing asked for a person.
 * - `unverified`: finished, but no passing test run backs it (no tests, they
 *   could not run, or they were broken before the team started).
 * - `needs-review`: something needs the owner's eyes — the task is 봐주세요.
 */
export const VERIFICATION_LEVELS = ['verified', 'unverified', 'needs-review'] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

export const VERIFICATION_ITEM_KEYS = [
  'tests',
  'typecheck',
  'review',
  'qa',
  'security',
  'changes',
  'integrity',
  'dependencies',
  'secrets',
] as const;
export type VerificationItemKey = (typeof VERIFICATION_ITEM_KEYS)[number];

export const VERIFICATION_ITEM_STATUSES = ['ok', 'warn', 'fail', 'skipped'] as const;
export type VerificationItemStatus = (typeof VERIFICATION_ITEM_STATUSES)[number];

export interface VerificationItem {
  key: VerificationItemKey;
  status: VerificationItemStatus;
  /** One plain Korean sentence for a non-programmer. */
  text: string;
}

export interface RunVerification {
  runId: string;
  level: VerificationLevel;
  /** One short Korean line that sums up the items. */
  headline: string;
  items: VerificationItem[];
  createdAt: string;
}
