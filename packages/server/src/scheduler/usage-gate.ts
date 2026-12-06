import {
  WINDOW_END_HOLD_PCT,
  isUsageWindowType,
  stageKo,
  usageReadingText,
  yieldRangeEnd,
  type TaskEngine,
  type UsageGateState,
  type UsageReading,
  type UsageWindowType,
  type UsageYieldSettings,
  type WsEvent,
} from '@aiteam/shared';
import {
  WINDOW_MS,
  getQuotaState,
  getUsageReading,
  getWindowEndHoldUntil,
  saveUsageReading,
  setWindowEndHoldUntil,
} from '../db/quota.js';
import { getRun, updateRunLastPauseReason, updateRunStatus } from '../db/runs.js';
import { getUsageYieldSettings } from '../db/usage-yield.js';
import { isCancelled } from '../engine/cancellation.js';
import { broadcast } from '../ws/hub.js';
import type { RunPipelineResult } from '../orchestrator/pipeline.js';

/**
 * M59 사용량 양보 — the usage gate.
 *
 * The owner uses the same Claude subscription by day as the team does
 * overnight. Two rules decide whether the next stage may start:
 *
 * - **Yield (opt-in).** In the hours the owner picked, once the plan window is
 *   at least their threshold used, no new stage starts until those hours end
 *   or the window refills, whichever is first. Work already running finishes.
 *   tick() stops picking Claude tasks (usageGateHeldEngines), and a run already
 *   going waits between stages, in place (usageGateBeforeStage).
 * - **Window end (always on).** At WINDOW_END_HOLD_PCT or more of the five-hour
 *   window, an Opus implementation stage — the biggest kind — is not started
 *   into a limit it would hit halfway: the run pauses and the engine sleeps
 *   until the refill, through the ordinary rate-limit sleep (handlePause).
 *
 * Both act only on a reading Claude actually sent (noteRateLimitInfo, fed by
 * the engine's rate_limit_event). No reading, or one whose window has since
 * refilled, and the gate does nothing — and every wait ends by the window's
 * refill or the end of the owner's hours, so nothing can wait forever.
 *
 * Codex sends no such reading, so the gate never touches Codex work.
 */

/** How often a run waiting in the owner's hours looks again — settings changed, hours over, window refilled. */
let pollMs = 30_000;

/** Test-only: shortens the wait between looks. */
export function setUsageGatePollMsForTests(ms: number): void {
  pollMs = ms;
}

// --- reading what Claude says ---------------------------------------------------

/** The SDK sends a fraction (0–1, a little over 1 past the cap). Above 2 it can only already be a percentage. */
function toPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const pct = value > 2 ? value : value * 100;
  return Math.round(pct * 10) / 10;
}

/** Unix seconds per the SDK; milliseconds tolerated. */
function toIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value > 1e11 ? value : value * 1000).toISOString();
}

function windowReading(raw: unknown, windowType: UsageWindowType | null, seenAt: string): UsageReading | null {
  if (!raw || typeof raw !== 'object') return null;
  const { utilization, resetsAt } = raw as { utilization?: unknown; resetsAt?: unknown };
  const utilizationPct = toPercent(utilization);
  const reset = toIso(resetsAt);
  if (utilizationPct == null || reset == null) return null;
  return { utilizationPct, windowType, resetsAt: reset, seenAt };
}

/**
 * Pulls a usage reading out of a rate_limit_event's `rate_limit_info`, or null
 * when it carries none.
 *
 * Prefers the five-hour window from `unifiedWindows`: the Claude Code runtime
 * attaches it to every observation (it is not in the SDK's published types,
 * hence the defensive reading). The top-level `utilization` is only sent once
 * a warning threshold is passed (90% of the five-hour window early in it, 25/
 * 50/75% of the week), describing whichever window is the limiting one.
 * Overage (paid credits) is never a plan window — ignored.
 */
export function readingFromRateLimitInfo(info: unknown, now = Date.now()): UsageReading | null {
  if (!info || typeof info !== 'object') return null;
  const i = info as Record<string, unknown>;
  const seenAt = new Date(now).toISOString();
  const windows = i.unifiedWindows;
  if (windows && typeof windows === 'object') {
    const five = windowReading((windows as Record<string, unknown>).five_hour, 'five_hour', seenAt);
    if (five) return five;
  }
  if (i.rateLimitType === 'overage') return null;
  return windowReading(
    { utilization: i.utilization, resetsAt: i.resetsAt },
    isUsageWindowType(i.rateLimitType) ? i.rateLimitType : null,
    seenAt,
  );
}

/**
 * Stores what a rate_limit_event said about usage, and tells the dashboard
 * when the number it shows moved. Called from the engine's event loop, so it
 * never throws: losing one reading is fine, breaking a stage is not.
 */
export function noteRateLimitInfo(info: unknown, engine: TaskEngine = 'claude'): void {
  try {
    const reading = readingFromRateLimitInfo(info);
    if (!reading) return;
    const before = getUsageReading(engine);
    saveUsageReading(reading, engine);
    const moved =
      !before ||
      Math.round(before.utilizationPct) !== Math.round(reading.utilizationPct) ||
      before.windowType !== reading.windowType ||
      before.resetsAt !== reading.resetsAt;
    if (moved && engine === 'claude') broadcastUsage();
  } catch (err) {
    console.warn(`[usage-gate] 사용량을 기록하지 못했어요: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- the decision ----------------------------------------------------------------

/** A reading that still describes a live window, or null — and unknown means the gate does nothing. */
export function liveUsageReading(reading: UsageReading | null, now: Date): UsageReading | null {
  if (!reading || !Number.isFinite(reading.utilizationPct)) return null;
  const resetsAt = Date.parse(reading.resetsAt);
  if (!Number.isFinite(resetsAt) || resetsAt <= now.getTime()) return null;
  return reading;
}

export type UsageGateDecision =
  | { action: 'go' }
  | { action: 'yield'; until: Date; reading: UsageReading; thresholdPct: number }
  | { action: 'window-end'; until: Date; reading: UsageReading };

export interface UsageGateInput {
  settings: UsageYieldSettings;
  reading: UsageReading | null;
  now: Date;
  /** The stage about to start; absent when only asking whether new work may start at all (tick). */
  stage?: { tier: string; implementation: boolean };
}

/** Pure: whether the next stage may start, and if not, until when it waits. */
export function decideUsageGate({ settings, reading, now, stage }: UsageGateInput): UsageGateDecision {
  const live = liveUsageReading(reading, now);
  if (!live) return { action: 'go' };
  const resetsAt = new Date(live.resetsAt);

  // Only the five-hour window "ends" soon enough to wait for. A weekly window
  // at 90% could be days from its refill — waiting that out would stall the
  // queue, so the build goes ahead and the ordinary rate-limit sleep catches
  // it if the limit really is hit.
  const fiveHourWindow =
    live.windowType === 'five_hour' || (live.windowType == null && resetsAt.getTime() - now.getTime() <= WINDOW_MS);
  if (
    stage?.implementation &&
    stage.tier === 'opus' &&
    fiveHourWindow &&
    live.utilizationPct >= WINDOW_END_HOLD_PCT
  ) {
    return { action: 'window-end', until: resetsAt, reading: live };
  }

  if (settings.enabled && live.utilizationPct >= settings.thresholdPct) {
    const hoursEnd = yieldRangeEnd(settings.ranges, now);
    if (hoursEnd) {
      const until = hoursEnd.getTime() < resetsAt.getTime() ? hoursEnd : resetsAt;
      return { action: 'yield', until, reading: live, thresholdPct: settings.thresholdPct };
    }
  }
  return { action: 'go' };
}

function decideNow(now: Date, stage?: UsageGateInput['stage']): UsageGateDecision {
  return decideUsageGate({ settings: getUsageYieldSettings(), reading: getUsageReading('claude'), now, stage });
}

// --- what the dashboard sees -------------------------------------------------------

/** "18:00", "내일 09:00", "12/9 09:00" — this computer's local time. */
export function clockLabel(at: Date, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayOf(at) - dayOf(now)) / 86_400_000);
  if (days <= 0) return hhmm;
  if (days === 1) return `내일 ${hhmm}`;
  return `${at.getMonth() + 1}/${at.getDate()} ${hhmm}`;
}

/** The reading GET /api/quota shows — null once its window has refilled. */
export function currentUsageReading(now = new Date()): UsageReading | null {
  return liveUsageReading(getUsageReading('claude'), now);
}

/** Why new Claude stages are held back right now, if they are — for GET /api/quota. */
export function currentUsageGate(now = new Date()): UsageGateState | null {
  const q = getQuotaState('claude');
  if (q.sleeping) {
    // Asleep: either the window-end hold this module started, or an ordinary
    // rate limit. Told apart by the wake time the hold wrote down.
    const hold = getWindowEndHoldUntil('claude');
    if (hold && q.sleepUntil && Math.abs(Date.parse(hold) - Date.parse(q.sleepUntil)) < 2_000) {
      return { kind: 'window-end', until: q.sleepUntil };
    }
    return null;
  }
  const decision = decideNow(now);
  return decision.action === 'yield' ? { kind: 'yield', until: decision.until.toISOString() } : null;
}

function broadcastUsage(): void {
  const q = getQuotaState('claude');
  const event: WsEvent = {
    type: 'quota-updated',
    windowTokensUsed: q.windowTokensUsed,
    windowResetAt: q.windowResetAt,
    sleeping: q.sleeping,
    usage: currentUsageReading(),
    usageGate: currentUsageGate(),
  };
  broadcast(event);
}

// --- the scheduler's side: may new work start? ---------------------------------------

/** The yield the last tick saw (its end, ISO), so a change is logged and shown once, not on every tick. */
let tickHeldUntil: string | null = null;

/** Test-only. */
export function resetUsageGateForTests(): void {
  tickHeldUntil = null;
  pollMs = 30_000;
}

/** When the yield the last tick saw ends (epoch ms), or null — the scheduler looks again right then (M60). */
export function usageGateHoldEndsAt(): number | null {
  return tickHeldUntil ? Date.parse(tickHeldUntil) : null;
}

/**
 * Engines whose new work waits for the owner's share right now. tick() leaves
 * them out when it picks the next task (and skips idle study with
 * them). Never throws — a broken gate must not stop the queue.
 */
export function usageGateHeldEngines(now = new Date()): TaskEngine[] {
  let until: Date | null = null;
  try {
    const decision = decideNow(now);
    if (decision.action === 'yield') until = decision.until;
  } catch (err) {
    console.warn(`[usage-gate] 양보 여부를 확인하지 못해 그냥 진행해요: ${err instanceof Error ? err.message : String(err)}`);
  }
  const key = until ? until.toISOString() : null;
  if (key !== tickHeldUntil) {
    tickHeldUntil = key;
    console.log(
      until
        ? `[usage-gate] 내 몫 남겨두는 중 — ${clockLabel(until, now)}까지 Claude 작업의 새 단계를 시작하지 않아요`
        : '[usage-gate] 양보가 끝나서 다시 일해요',
    );
    try {
      broadcastUsage();
    } catch {
      // the dashboard catches up on its next refresh
    }
  }
  return until ? ['claude'] : [];
}

// --- the pipeline's side: may THIS stage start? ----------------------------------------

export interface UsageGateStageParams {
  runId: string;
  engine: TaskEngine;
  /** Stage name (backend, devops, ...). */
  stage: string;
  /** The model tier the router settled on for it. */
  tier: string;
  /** Whether the stage writes code (an implementation stage). */
  implementation: boolean;
  emit: (event: WsEvent) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Called right before a stage starts. Returns null to go ahead (possibly after
 * waiting here through the owner's hours), or a paused result the pipeline
 * returns as-is (the window-end hold) — the scheduler then sleeps the engine
 * until the window refills, exactly as for a rate limit.
 */
export async function usageGateBeforeStage(p: UsageGateStageParams): Promise<RunPipelineResult | null> {
  if (p.engine !== 'claude') return null;
  const stageInfo = { tier: p.tier, implementation: p.implementation };
  let waitedFrom: string | null | undefined; // the run's own pause note from before the wait; undefined = never waited
  let shownUntil: string | null = null;

  for (;;) {
    // A cancel while waiting: let the stage start, and the engine reports it
    // cancelled at once without spending anything (see runAgentStage).
    if (isCancelled(p.runId)) return null;

    const now = new Date();
    let decision: UsageGateDecision;
    try {
      decision = decideNow(now, stageInfo);
    } catch (err) {
      console.warn(`[usage-gate] 확인하지 못해 그냥 진행해요: ${err instanceof Error ? err.message : String(err)}`);
      decision = { action: 'go' };
    }

    if (decision.action === 'window-end') return holdForWindowEnd(p, decision, now);

    if (decision.action === 'go') {
      if (waitedFrom === undefined) return null;
      // While this run waited, another one may have hit the limit and put the
      // engine to sleep. The pipeline's own check for that ran before the
      // wait, so honour it here: keep waiting until the scheduler wakes it.
      const q = getQuotaState(p.engine);
      if (q.sleeping && q.activeRunId !== p.runId) {
        await sleep(pollMs);
        continue;
      }
      updateRunLastPauseReason(p.runId, waitedFrom);
      console.log(`[usage-gate] run ${p.runId.slice(0, 8)}: 양보가 끝나서 ${stageKo(p.stage)} 차례를 시작해요`);
      return null;
    }

    // Yield: wait here, between stages. The slot stays this run's — no other
    // Claude task could start now anyway (tick holds them back too).
    if (waitedFrom === undefined) waitedFrom = getRun(p.runId)?.lastPauseReason ?? null;
    const until = decision.until.toISOString();
    if (until !== shownUntil) {
      shownUntil = until;
      const reason =
        `내 몫 남겨두는 중 · ${clockLabel(decision.until, now)}에 다시 ` +
        `(${usageReadingText(decision.reading)}, 기준 ${decision.thresholdPct}%) — ${stageKo(p.stage)} 차례는 그때 시작해요`;
      updateRunLastPauseReason(p.runId, reason);
      console.log(`[usage-gate] run ${p.runId.slice(0, 8)}: ${reason}`);
      try {
        broadcastUsage();
      } catch {
        // shown on the next refresh
      }
    }
    await sleep(Math.max(1, Math.min(decision.until.getTime() - now.getTime(), pollMs)));
  }
}

/**
 * Near the window's end, an Opus build waits for the refill: the run pauses
 * here, and the scheduler's ordinary rate-limit sleep (handlePause, fed the
 * refill time as `resetsAt`) holds the engine until then and resumes this run
 * at this same stage. The wake time is written down so the dashboard can tell
 * this sleep from a real limit.
 */
function holdForWindowEnd(
  p: UsageGateStageParams,
  decision: Extract<UsageGateDecision, { action: 'window-end' }>,
  now: Date,
): RunPipelineResult {
  const resetsAt = Math.round(decision.until.getTime() / 1000);
  setWindowEndHoldUntil(new Date(resetsAt * 1000).toISOString(), p.engine);
  const reason =
    `${usageReadingText(decision.reading)} — 거의 다 써서, 큰 일인 ${stageKo(p.stage)} 차례는 ` +
    `창이 다시 채워지는 ${clockLabel(decision.until, now)}에 시작해요`;
  updateRunStatus(p.runId, 'paused');
  updateRunLastPauseReason(p.runId, reason);
  p.emit({ type: 'run-halted', runId: p.runId, reason, haltedAt: now.toISOString(), resetsAt });
  console.log(`[usage-gate] run ${p.runId.slice(0, 8)}: ${reason}`);
  return { runId: p.runId, status: 'paused', resetsAt, reason };
}
