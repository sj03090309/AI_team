import type { UsageGateState, UsageReading } from './usage-yield.js';

/**
 * Single-row snapshot of the Claude Pro/Max rate-limit window and the
 * scheduler's sleep state (see server/src/db/quota.ts and
 * server/src/scheduler/index.ts). Exposed read-only via GET /api/quota,
 * intended for the M9 dashboard UI.
 */
export interface QuotaState {
  /** Tokens consumed (input+output+cache) across all stage calls in the current rate-limit window. */
  windowTokensUsed: number;
  windowStartedAt: string | null;
  /** ISO timestamp of the current window's reset, if known (from a rate_limit_event's resetsAt). */
  windowResetAt: string | null;
  sleeping: boolean;
  /** ISO timestamp the scheduler is sleeping until, if `sleeping` is true. */
  sleepUntil: string | null;
  lastRateLimitAt: string | null;
  activeTaskId: string | null;
  activeRunId: string | null;
  /** Consecutive times a rate limit was hit without a usable resetsAt — drives the exponential backoff fallback. Resets to 0 on a clean stage completion. */
  consecutiveFailures: number;
  updatedAt: string;
  /**
   * Set when the scheduler stopped because the login token stopped working
   * (M46). Only GET /api/quota fills this in — it is process state, not a
   * column — so a dashboard opened after the fact can still say why nothing
   * is moving.
   */
  authHalt?: { message: string; at: string; engine?: 'claude' | 'codex' } | null;
  /** Free space on the projects' disk; `low` = new tasks are held back (M50). */
  disk?: { freeMb: number | null; low: boolean };
  /**
   * Codex's own usage window (M51) — a separate limit from Claude's, so one
   * running out never pauses the other's tasks. Only on GET /api/quota.
   */
  codex?: { sleeping: boolean; sleepUntil: string | null; windowTokensUsed: number };
  /**
   * How much of the plan window Claude last said is used (M59) — null when it
   * has not said, or the window it spoke of has since refilled. Only on
   * GET /api/quota.
   */
  usageReading?: UsageReading | null;
  /** Why new stages are being held back right now, if they are (M59). Only on GET /api/quota. */
  usageGate?: UsageGateState | null;
}
