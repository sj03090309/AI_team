import {
  DEFAULT_TASK_ENGINE,
  isUsageWindowType,
  type QuotaState,
  type TaskEngine,
  type UsageReading,
} from '@aiteam/shared';
import { getDb, prepareCached } from './index.js';
import { queueStateChanged } from './queue-signal.js';

/**
 * One row per coding agent (M51). Claude keeps the original 'singleton' row so
 * an existing database carries on untouched; Codex gets its own, because its
 * limit is a different account's and running one out must not pause the other.
 */
const ROW_ID: Record<TaskEngine, string> = { claude: 'singleton', codex: 'codex' };
/** Length of a Claude Pro/Max usage window, counted from its first use (rateLimitType "five_hour"). */
export const WINDOW_MS = 5 * 60 * 60_000;

interface QuotaRow {
  id: string;
  window_tokens_used: number;
  window_started_at: string | null;
  window_reset_at: string | null;
  sleeping: number;
  sleep_until: string | null;
  last_rate_limit_at: string | null;
  active_task_id: string | null;
  active_run_id: string | null;
  consecutive_failures: number;
  updated_at: string;
}

function rowToQuotaState(row: QuotaRow): QuotaState {
  return {
    windowTokensUsed: row.window_tokens_used,
    windowStartedAt: row.window_started_at,
    windowResetAt: row.window_reset_at,
    sleeping: row.sleeping === 1,
    sleepUntil: row.sleep_until,
    lastRateLimitAt: row.last_rate_limit_at,
    activeTaskId: row.active_task_id,
    activeRunId: row.active_run_id,
    consecutiveFailures: row.consecutive_failures,
    updatedAt: row.updated_at,
  };
}

const rowEnsured = new Set<string>();

/** Ensures the engine's `quota_state` row exists. Runs its INSERT once per process. */
function ensureRow(id: string): void {
  if (rowEnsured.has(id)) return;
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO quota_state (id, window_tokens_used, window_started_at, window_reset_at, sleeping, sleep_until, last_rate_limit_at, active_task_id, active_run_id, consecutive_failures, updated_at)
       VALUES (@id, 0, NULL, NULL, 0, NULL, NULL, NULL, NULL, 0, @updatedAt)
       ON CONFLICT (id) DO NOTHING`,
    )
    .run({ id, updatedAt: now });
  rowEnsured.add(id);
}

/** Reads an engine's quota_state row (creating the default row on first access). Claude by default. */
export function getQuotaState(engine: TaskEngine = DEFAULT_TASK_ENGINE): QuotaState {
  const id = ROW_ID[engine];
  ensureRow(id);
  const row = prepareCached('SELECT * FROM quota_state WHERE id = ?').get(id) as QuotaRow;
  return rowToQuotaState(row);
}

export interface QuotaStatePatch {
  windowTokensUsed?: number;
  windowStartedAt?: string | null;
  windowResetAt?: string | null;
  sleeping?: boolean;
  sleepUntil?: string | null;
  lastRateLimitAt?: string | null;
  activeTaskId?: string | null;
  activeRunId?: string | null;
  consecutiveFailures?: number;
}

/** Partial update of an engine's quota_state row — only fields present in `patch` change. */
export function updateQuotaState(patch: QuotaStatePatch, engine: TaskEngine = DEFAULT_TASK_ENGINE): QuotaState {
  const current = getQuotaState(engine);
  const next: QuotaState = {
    windowTokensUsed: patch.windowTokensUsed ?? current.windowTokensUsed,
    windowStartedAt: patch.windowStartedAt !== undefined ? patch.windowStartedAt : current.windowStartedAt,
    windowResetAt: patch.windowResetAt !== undefined ? patch.windowResetAt : current.windowResetAt,
    sleeping: patch.sleeping ?? current.sleeping,
    sleepUntil: patch.sleepUntil !== undefined ? patch.sleepUntil : current.sleepUntil,
    lastRateLimitAt: patch.lastRateLimitAt !== undefined ? patch.lastRateLimitAt : current.lastRateLimitAt,
    activeTaskId: patch.activeTaskId !== undefined ? patch.activeTaskId : current.activeTaskId,
    activeRunId: patch.activeRunId !== undefined ? patch.activeRunId : current.activeRunId,
    consecutiveFailures: patch.consecutiveFailures ?? current.consecutiveFailures,
    updatedAt: new Date().toISOString(),
  };

  getDb()
    .prepare(
      `UPDATE quota_state SET
         window_tokens_used = @windowTokensUsed,
         window_started_at = @windowStartedAt,
         window_reset_at = @windowResetAt,
         sleeping = @sleeping,
         sleep_until = @sleepUntil,
         last_rate_limit_at = @lastRateLimitAt,
         active_task_id = @activeTaskId,
         active_run_id = @activeRunId,
         consecutive_failures = @consecutiveFailures,
         updated_at = @updatedAt
       WHERE id = @id`,
    )
    .run({
      id: ROW_ID[engine],
      windowTokensUsed: next.windowTokensUsed,
      windowStartedAt: next.windowStartedAt,
      windowResetAt: next.windowResetAt,
      sleeping: next.sleeping ? 1 : 0,
      sleepUntil: next.sleepUntil,
      lastRateLimitAt: next.lastRateLimitAt,
      activeTaskId: next.activeTaskId,
      activeRunId: next.activeRunId,
      consecutiveFailures: next.consecutiveFailures,
      updatedAt: next.updatedAt,
    });
  // An engine went to sleep or woke up (M60). Token counts alone change nothing the scheduler decides.
  if (patch.sleeping !== undefined || patch.sleepUntil !== undefined) queueStateChanged();

  return next;
}

/**
 * Starts a new rate-limit window once the previous one's reset time has passed.
 *
 * A Claude rate-limit window is rolling: at `windowResetAt` the allowance
 * refills and the next window's spending starts from zero. Nothing used to do
 * this, so `window_tokens_used` was never a *window* total — it was a lifetime
 * total that only ever grew (4.7M tokens across four days in one real DB), and
 * `window_reset_at` stayed pinned in the past, which made the dashboard's
 * reset countdown read "곧" forever.
 *
 * Deliberately lazy rather than timer-driven: it is called on every read the
 * UI sees and before every increment, so the rollover happens the first time
 * anyone looks, with no background timer to keep alive or recover after a
 * restart.
 *
 * `windowResetAt` is cleared rather than advanced because the next reset time
 * is only ever learned from a rate-limit response (see scheduler handlePause) —
 * inventing one here would put a made-up countdown on screen.
 *
 * NOTE: must not be called from getQuotaState(). updateQuotaState() reads
 * current state first, so a rollover-on-read would recurse forever.
 */
export function rolloverWindowIfElapsed(engine: TaskEngine = DEFAULT_TASK_ENGINE): QuotaState {
  const current = getQuotaState(engine);
  const now = Date.now();
  const resetPassed =
    current.windowResetAt != null && new Date(current.windowResetAt).getTime() <= now;
  // The reset time is only ever learned from a rate-limit response, so a
  // window that never hit the limit never got one — and never rolled over.
  // One real database showed "이번 시간에 쓴 양 9,009,500" two months after
  // the window it described: every study and scout since had piled onto it,
  // and the assistant's per-window allowance was checked against that pile.
  // Claude's window runs five hours from its first use, so a window that
  // started longer ago than that is over whether or not we were told.
  const outlived =
    current.windowResetAt == null &&
    current.windowStartedAt != null &&
    new Date(current.windowStartedAt).getTime() + WINDOW_MS <= now;
  if (!resetPassed && !outlived) return current;
  return updateQuotaState(
    {
      windowTokensUsed: 0,
      windowStartedAt: null,
      windowResetAt: null,
    },
    engine,
  );
}

/** Increments window_tokens_used, setting window_started_at on first use. Called from wallet/index.ts on every recorded stage usage. */
export function incrementWindowTokens(delta: number, engine: TaskEngine = DEFAULT_TASK_ENGINE): QuotaState {
  // Roll first, so spend after a reset lands in the new window, not the old one.
  const current = rolloverWindowIfElapsed(engine);
  return updateQuotaState(
    {
      windowTokensUsed: current.windowTokensUsed + delta,
      windowStartedAt: current.windowStartedAt ?? new Date().toISOString(),
    },
    engine,
  );
}

// --- M59: the plan-usage reading and the window-end hold ----------------------
// Kept apart from QuotaState/updateQuotaState on purpose: those carry the
// sleep machinery every engine path writes, and none of them should have to
// know these columns exist to leave them alone. Claude's row by default — only
// Claude sends a usage reading (the default task engine is Codex since M52).

interface UsageRow {
  usage_pct: number | null;
  usage_window: string | null;
  usage_resets_at: string | null;
  usage_seen_at: string | null;
  window_end_hold_until: string | null;
}

function usageRow(engine: TaskEngine): UsageRow {
  const id = ROW_ID[engine];
  ensureRow(id);
  return prepareCached(
    'SELECT usage_pct, usage_window, usage_resets_at, usage_seen_at, window_end_hold_until FROM quota_state WHERE id = ?',
  ).get(id) as UsageRow;
}

/** The last reading stored for the engine, stale or not — null if Claude never sent one. */
export function getUsageReading(engine: TaskEngine = 'claude'): UsageReading | null {
  const row = usageRow(engine);
  if (row.usage_pct == null || row.usage_resets_at == null || row.usage_seen_at == null) return null;
  return {
    utilizationPct: row.usage_pct,
    windowType: isUsageWindowType(row.usage_window) ? row.usage_window : null,
    resetsAt: row.usage_resets_at,
    seenAt: row.usage_seen_at,
  };
}

export function saveUsageReading(reading: UsageReading, engine: TaskEngine = 'claude'): void {
  const id = ROW_ID[engine];
  ensureRow(id);
  getDb()
    .prepare(
      `UPDATE quota_state SET usage_pct = @pct, usage_window = @window, usage_resets_at = @resetsAt, usage_seen_at = @seenAt
       WHERE id = @id`,
    )
    .run({ id, pct: reading.utilizationPct, window: reading.windowType, resetsAt: reading.resetsAt, seenAt: reading.seenAt });
  // The usage gate decides from this reading (M60: the scheduler looks again).
  queueStateChanged();
}

/** When the sleep an Opus build took near the window's end lets go (ISO), if one was ever taken. */
export function getWindowEndHoldUntil(engine: TaskEngine = 'claude'): string | null {
  return usageRow(engine).window_end_hold_until;
}

export function setWindowEndHoldUntil(until: string | null, engine: TaskEngine = 'claude'): void {
  const id = ROW_ID[engine];
  ensureRow(id);
  getDb().prepare('UPDATE quota_state SET window_end_hold_until = ? WHERE id = ?').run(until, id);
  queueStateChanged();
}
