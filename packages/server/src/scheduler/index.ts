import type { Task, TaskStatus, WsEvent } from '@aiteam/shared';
import { config } from '../config.js';
import { getQuotaState, rolloverWindowIfElapsed, updateQuotaState } from '../db/quota.js';
import { listRuns, updateRunStatus } from '../db/runs.js';
import { findNextTask, lastTaskActivityAt, listTasks, updateTask } from '../db/tasks.js';
import { notifyDesktop } from '../notify/desktop.js';
import { diskState } from '../power/disk.js';
import { setKeepAwake } from '../power/keep-awake.js';
import { pickRoleToStudy, studyRole } from '../study/index.js';
import { scoutForIdeas } from '../scout/index.js';
import { createRun, runPipeline, type RunPipelineResult } from '../orchestrator/pipeline.js';
import { planTask } from '../presets/compose.js';
import { resolvePreset } from '../presets/index.js';
import { broadcast } from '../ws/hub.js';

const POLL_INTERVAL_MS = 5_000;
/** A single setTimeout is capped to this so a multi-hour sleep re-checks periodically (clock changes, boot recovery). */
const MAX_TIMER_MS = 10 * 60_000;
/** Never sleep longer than this in one go, guarding against a bogus `resetsAt` from the rate-limit signal. */
const SLEEP_CAP_MS = 24 * 60 * 60_000;
/** Exponential-backoff fallback when a rate limit gives us no usable resetsAt (see handlePause). */
const BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000];

let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
/**
 * Workspaces with a task currently in flight (M12). Replaces the old
 * "exactly one run system-wide" gate (db/runs.findActiveRun(), still used by
 * the legacy manual POST /api/runs endpoint) with "at most one run PER
 * workspace, up to config.maxConcurrentRuns workspaces at once" — two tasks
 * racing `git commit`/`git add -A` in the same checkout would corrupt it, so
 * the same-workspace exclusion is absolute regardless of the concurrency cap.
 */
const activeWorkspaces = new Set<string>();
/** True while an idle-time study session is in flight (M16). */
let studying = false;
/**
 * When the last study started. Seeded to boot time so a server that restarts
 * frequently doesn't study on every start — real work should get the first
 * window after a restart.
 */
let lastStudyAt = Date.now();
/** True while an idea-scouting round is in flight (M26). */
let scouting = false;
/** When the last scouting round started — seeded like lastStudyAt, and for the same reason. */
let lastScoutAt = Date.now();
/**
 * Set when a stage reports an authentication error (expired/revoked token).
 * Unlike a rate limit, waiting won't fix it — so the scheduler stops picking
 * up work entirely rather than failing every queued task in a loop. Cleared
 * by restarting the process, or by resumeAfterAuthFix() once the owner has
 * put a fresh token in .env (the dashboard's "다시 시작" button).
 */
let haltedAuth = false;
/** Whether the last tick held new tasks back for lack of disk space — logged once per episode. */
let diskHeld = false;
/** What the auth failure said and when — kept so a page opened later can still show it. */
let authHalt: { message: string; at: string } | null = null;

/**
 * Why the scheduler is stopped, if it is (null = running normally).
 *
 * The halt used to exist only as one WebSocket event. A dashboard opened the
 * next morning — the only time anyone looks — never received it, so the
 * queue sat frozen behind a perfectly normal-looking page.
 */
export function getAuthHalt(): { message: string; at: string } | null {
  return authHalt;
}

/**
 * Starts the queue again after the owner fixed the token (M46).
 *
 * Re-reads only the OAuth token from .env, so "claude setup-token → paste →
 * 다시 확인" works without a terminal restart. Picks the queue back up on the
 * next tick; if the token is still bad, the first stage fails the same way
 * and the halt comes straight back — nothing is lost by trying.
 */
export function resumeAfterAuthFix(reloadToken: () => boolean): { resumed: boolean; tokenReloaded: boolean } {
  if (!haltedAuth) return { resumed: false, tokenReloaded: false };
  const tokenReloaded = reloadToken();
  haltedAuth = false;
  authHalt = null;
  console.log(`[scheduler] 로그인 문제 해결 후 다시 시작 (열쇠 다시 읽음: ${tokenReloaded ? '예' : '아니오'})`);
  scheduleNextTick(0);
  return { resumed: true, tokenReloaded };
}

/**
 * M8 scheduler: drains the task queue one task at a time, and — the whole
 * point of this product — sleeps through Claude Pro rate-limit windows and
 * resumes automatically when they reset, instead of hammering a dead quota.
 *
 * Started once at server boot. First runs boot recovery (re-arming any sleep
 * that was in progress, and requeuing work orphaned by a previous crash),
 * then polls: every 5s when idle, immediately after finishing a task, and —
 * while rate-limited — exactly until the reset time.
 */
export function startScheduler(): void {
  if (started) return;
  started = true;
  recoverOnBoot();
  scheduleNextTick(0);
}

/**
 * Test-only teardown. The scheduler is designed to poll forever (that's the
 * whole point in production) so nothing else in this file ever clears its
 * timer — a test that calls startScheduler() must call this after, or the
 * process never exits. Not used outside test/.
 */
export function stopSchedulerForTests(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  started = false;
  haltedAuth = false;
  authHalt = null;
  activeWorkspaces.clear();
  setKeepAwake(false);
}

/**
 * Restores a consistent state after a (possibly unclean) restart:
 * - Any task/run still marked 'running' can only be a leftover from a process
 *   that died mid-run — put it back to 'paused' so it resumes cleanly.
 * - If we were sleeping and the wake time already passed while we were down,
 *   clear the sleep so the first tick resumes immediately; otherwise leave it
 *   and the normal sleep-honoring path re-arms the timer.
 */
function recoverOnBoot(): void {
  for (const t of listTasks()) {
    if (t.status === 'running') updateTask(t.id, { status: 'paused' });
  }
  for (const r of listRuns()) {
    if (r.status === 'running' || r.status === 'queued') updateRunStatus(r.id, 'paused');
  }

  const q = getQuotaState();
  if (q.sleeping && q.sleepUntil) {
    if (new Date(q.sleepUntil).getTime() <= Date.now()) {
      updateQuotaState({ sleeping: false, sleepUntil: null });
      console.log('[scheduler] boot: sleep window already elapsed — resuming now');
    } else {
      console.log(`[scheduler] boot: still rate-limited, sleeping until ${q.sleepUntil}`);
    }
  }
}

function scheduleNextTick(delayMs: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    void tick();
  }, delayMs);
}

/**
 * Fills every open concurrency slot with the next eligible task, then
 * returns. Deliberately synchronous start-to-finish (every DB call here is
 * better-sqlite3, i.e. sync, and the tasks it starts are fired with `void`
 * rather than awaited) — so unlike the old single-run scheduler, tick() never
 * straddles an await and re-entrancy is impossible by construction. No
 * `draining`-style guard needed any more: unbounded runTask() invocations for
 * DISTINCT workspaces are now the whole point, and same-workspace exclusion
 * is enforced separately via `activeWorkspaces`.
 */
async function tick(): Promise<void> {
  if (haltedAuth) return; // hard stop until the token is fixed + process restarted

  // Honor an active sleep window before touching the queue. Roll the spend
  // counter over first: waking up from a rate limit is exactly the moment a
  // new window begins, and the broadcasts below should carry the fresh number.
  const quota = rolloverWindowIfElapsed();
  // Hold the Mac awake for as long as there is real work — including a
  // rate-limit wait, which is exactly when an idle Mac falls asleep and the
  // wake-up timer stops meaning anything (see power/keep-awake.ts). Optional
  // idle study and scouting never count.
  // No new task on a nearly full disk (see power/disk.ts). Work already in
  // flight carries on; the queue resumes by itself once space is freed.
  const disk = diskState();
  if (disk.low !== diskHeld) {
    diskHeld = disk.low;
    console.warn(
      disk.low
        ? `[scheduler] 디스크 여유가 ${disk.freeMb}MB뿐이라 새 작업을 시작하지 않고 기다려요`
        : '[scheduler] 디스크 공간이 생겨서 다시 작업을 시작해요',
    );
    // The dashboard's notice comes from the quota snapshot — tell it to look.
    emitQuotaUpdated();
  }
  setKeepAwake(
    quota.sleeping || activeWorkspaces.size > 0 || (!disk.low && findNextTask() != null),
  );
  if (quota.sleeping) {
    const untilMs = quota.sleepUntil ? new Date(quota.sleepUntil).getTime() : 0;
    const remaining = untilMs - Date.now();
    if (remaining > 0) {
      scheduleNextTick(Math.min(remaining, MAX_TIMER_MS));
      return;
    }
    // Wake up.
    updateQuotaState({ sleeping: false, sleepUntil: null });
    broadcast({
      type: 'waking',
      taskId: quota.activeTaskId,
      runId: quota.activeRunId,
      wokeAt: new Date().toISOString(),
    });
    emitQuotaUpdated();
  }

  while (!disk.low && activeWorkspaces.size < config.maxConcurrentRuns) {
    const task = findNextTask([...activeWorkspaces]);
    if (!task) break;
    activeWorkspaces.add(task.workspacePath);
    void runTaskSlot(task);
  }

  maybeStudy();
  maybeScout();

  scheduleNextTick(POLL_INTERVAL_MS);
}

/**
 * Idle-time craft study (M16) — see study/index.ts for what it does and why.
 *
 * Every condition here exists to make sure this can never take anything away
 * from real work: nothing may be queued or in flight, the quota window must
 * not be sleeping, and studies are spaced hours apart. The queue is re-checked
 * inside runStudy() too, because the study itself takes minutes and a task can
 * arrive while it runs.
 */
function maybeStudy(): void {
  if (!config.studyEnabled) return;
  if (studying) return;
  if (activeWorkspaces.size > 0) return;
  // Anything at all waiting in the queue means the team is not idle.
  if (findNextTask()) return;
  if (Date.now() - lastStudyAt < config.studyIntervalMs) return;
  if (ownerDormant()) return;

  const role = pickRoleToStudy();
  if (!role) return;

  studying = true;
  lastStudyAt = Date.now();
  void runStudy(role);
}

/**
 * Nobody has used the queue lately — see config.studyDormantMs. An install
 * with no tasks at all counts too: there is no next task to study for yet.
 */
function ownerDormant(now = Date.now()): boolean {
  const last = lastTaskActivityAt();
  return last == null || now - new Date(last).getTime() > config.studyDormantMs;
}

/**
 * Idea scouting (M26) — see scout/index.ts for what it does and why.
 *
 * Gated exactly like maybeStudy, and for exactly the same reason: this is
 * optional work that exists to fill an empty night, so it must never be able
 * to take a slot, a token, or a moment away from something the owner actually
 * asked for. Nothing queued, nothing running, not rate-limited, hours since
 * the last round.
 */
function maybeScout(): void {
  if (!config.scoutEnabled) return;
  if (scouting || studying) return;
  if (activeWorkspaces.size > 0) return;
  if (findNextTask()) return;
  if (Date.now() - lastScoutAt < config.scoutIntervalMs) return;

  scouting = true;
  lastScoutAt = Date.now();
  void runScout();
}

async function runScout(): Promise<void> {
  try {
    const filed = await scoutForIdeas();
    if (filed > 0) {
      console.log(`[scout] 만들어볼 만한 것 ${filed}가지를 제안 목록에 올려뒀어요`);
      broadcast({ type: 'backlog-updated', addedCount: filed, at: new Date().toISOString() });
    }
  } catch (err) {
    // Reading the internet is the least important thing this program does; a
    // failure here must be invisible to the queue.
    console.warn(`[scout] 아이디어 찾기 실패: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    scouting = false;
  }
}

async function runStudy(role: string): Promise<void> {
  try {
    const result = await studyRole(role);
    if (result) {
      console.log(`[study] ${role}가 요즘 흐름 ${result.noteCount}건을 정리했어요`);
      broadcast({ type: 'studied', role, noteCount: result.noteCount, at: new Date().toISOString() });
    }
  } catch (err) {
    // Studying is entirely optional work; a failure must never touch the queue.
    console.warn(`[study] ${role} 학습 실패: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    studying = false;
    emitQuotaUpdated();
  }
}

/** Runs one task to completion, then frees its workspace slot and tries to fill it again. */
async function runTaskSlot(task: Task): Promise<void> {
  try {
    await runTask(task);
  } catch (err) {
    console.error(`[scheduler] task ${task.id} threw unexpectedly:`, err);
    updateTask(task.id, { status: 'failed' });
    emitTaskUpdated(task.id, 'failed');
    // Belt-and-braces: the engine already classifies auth failures, but if one
    // ever escapes as a raw throw we must still stop instead of burning
    // through every remaining task with the same broken credential.
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b401\b|\b403\b|authenticat|unauthor|oauth|token is invalid/i.test(msg)) {
      haltAuth(task.id, null, msg);
    }
  } finally {
    activeWorkspaces.delete(task.workspacePath);
    if (!haltedAuth) scheduleNextTick(0);
  }
}


/**
 * Stop the whole scheduler on a credential failure. Waiting cannot fix a dead
 * token, so continuing would just mark every remaining task failed — the exact
 * overnight wipe-out this guard exists to prevent.
 */
function haltAuth(taskId: string | null, runId: string | null, message: string): void {
  if (haltedAuth) return;
  haltedAuth = true;
  authHalt = { message, at: new Date().toISOString() };
  // Nothing can run until a person fixes the token — no reason to keep the
  // machine up all night for a queue that is frozen.
  setKeepAwake(false);
  broadcast({
    type: 'auth-error',
    taskId,
    runId,
    message,
    occurredAt: new Date().toISOString(),
  });
  console.error(
    `[scheduler] AUTH ERROR — scheduler halted so it doesn't fail every queued task overnight.\n` +
      `  ${message}\n` +
      '  Fix: run `claude setup-token`, update CLAUDE_CODE_OAUTH_TOKEN in .env, then restart the server.',
  );
  // The worst overnight outcome there is: the whole queue is now stalled and
  // only a human with a terminal can start it again.
  notifyDesktop('로그인이 풀렸어요', '열쇠를 다시 발급해야 이어서 할 수 있어요 🔑', true);
}

async function runTask(task: Task): Promise<void> {
  // 'auto' composes a pipeline from the task text. Deterministic for a given
  // prompt, so a resumed task rebuilds the identical stage list.
  const preset = task.preset === 'auto' ? planTask(task.prompt).preset : resolvePreset(task.preset);
  if (!preset) {
    console.error(`[scheduler] task ${task.id} references unknown preset "${task.preset}"`);
    updateTask(task.id, { status: 'failed' });
    emitTaskUpdated(task.id, 'failed');
    return;
  }

  // A paused task with a run already attached is a resume (rate-limited
  // mid-pipeline); anything else is a fresh start.
  const resuming = task.status === 'paused' && task.runId != null;
  let runId: string;

  if (resuming) {
    runId = task.runId!;
    updateRunStatus(runId, 'running');
    updateTask(task.id, { status: 'running' });
    broadcast({ type: 'resumed', taskId: task.id, runId, resumedAt: new Date().toISOString() });
  } else {
    updateTask(task.id, { status: 'running' });
    emitTaskUpdated(task.id, 'running');
    const run = createRun({ task: task.prompt, preset });
    updateTask(task.id, { runId: run.id });
    runId = run.id;
    broadcast({ type: 'task-started', taskId: task.id, runId, startedAt: new Date().toISOString() });
  }

  const result = await runPipeline({
    runId,
    task: task.prompt,
    preset,
    workspacePath: task.workspacePath,
    onEvent: broadcast,
  });

  if (result.status === 'paused') {
    handlePause(task, runId, result);
    return;
  }

  if (result.status === 'failed' && result.authError) {
    updateTask(task.id, { status: 'failed' });
    haltAuth(task.id, runId, result.reason ?? 'authentication failed');
    return;
  }

  // Cancelled (M12): a deliberate stop, not a quota event either way — leave
  // consecutiveFailures untouched rather than resetting it like a clean
  // completion or counting it against the backoff like a failure.
  if (result.status === 'cancelled') {
    updateTask(task.id, { status: 'cancelled' });
    broadcast({
      type: 'task-completed',
      taskId: task.id,
      runId,
      status: 'cancelled',
      completedAt: new Date().toISOString(),
    });
    return;
  }

  // 'needs-review' (M17): the pipeline finished every stage, but the tech
  // lead's verdict still asks for changes. Not a failure — the work exists and
  // is committed — and not a success either, so it gets its own resting place
  // instead of being filed under 다 됐어요.
  const finalStatus: TaskStatus =
    result.status !== 'completed'
      ? 'failed'
      : result.verdict === 'rejected'
        ? 'needs-review'
        : 'completed';
  if (result.status === 'completed') {
    // The run reached the end without a rate limit, so the quota is flowing
    // again — reset the backoff counter regardless of the verdict.
    updateQuotaState({ consecutiveFailures: 0 });
  }
  updateTask(task.id, { status: finalStatus });
  broadcast({
    type: 'task-completed',
    taskId: task.id,
    runId,
    status: finalStatus,
    completedAt: new Date().toISOString(),
  });

  // The browser can only be told this if a tab happens to be open, which
  // overnight it is not — post to Notification Center from here as well.
  // A failure gets a sound: it is the one outcome that needs a human.
  const label = taskLabel(task);
  if (finalStatus === 'completed') {
    notifyDesktop(label, '일을 다 끝냈어요 ✅');
  } else if (finalStatus === 'needs-review') {
    // No sound: nothing is broken and nothing is blocked — it just wants eyes.
    notifyDesktop(label, '다 했지만 팀장이 수정을 요구했어요 — 확인해 주세요 👀');
  } else {
    notifyDesktop(label, '일이 실패했어요 — 확인해 주세요', true);
  }

  emitQuotaUpdated();
}

/** Short human name for a task, for notification subtitles. */
function taskLabel(task: Task): string {
  const raw = task.title?.trim() || task.prompt.split('\n')[0];
  return raw.length > 40 ? `${raw.slice(0, 39)}…` : raw;
}

/**
 * A stage hit a Claude rate limit. Compute when to wake — the real `resetsAt`
 * if we got one, else an exponential backoff — record the sleep in
 * quota_state, and emit the quota-exhausted/sleeping events. The next tick
 * sees `sleeping` and waits; when the window clears it wakes and re-picks this
 * same task (findNextTask returns 'paused' tasks), and runPipeline skips the
 * stages it already finished (git-committed) before the limit hit.
 */
function handlePause(task: Task, runId: string, result: RunPipelineResult): void {
  const now = Date.now();
  let sleepUntilMs: number;
  let usedFallback: boolean;

  if (result.resetsAt) {
    sleepUntilMs = result.resetsAt * 1000;
    usedFallback = false;
    updateQuotaState({
      consecutiveFailures: 0,
      windowResetAt: new Date(result.resetsAt * 1000).toISOString(),
    });
  } else {
    const q = getQuotaState();
    const n = q.consecutiveFailures + 1;
    sleepUntilMs = now + BACKOFF_STEPS_MS[Math.min(n - 1, BACKOFF_STEPS_MS.length - 1)];
    usedFallback = true;
    updateQuotaState({ consecutiveFailures: n });
  }

  // Clamp: never before now (a resetsAt already in the past → wake next tick),
  // never past the safety cap.
  sleepUntilMs = Math.max(now, Math.min(sleepUntilMs, now + SLEEP_CAP_MS));
  const sleepUntil = new Date(sleepUntilMs).toISOString();

  updateTask(task.id, { status: 'paused' });
  updateQuotaState({
    sleeping: true,
    sleepUntil,
    lastRateLimitAt: new Date().toISOString(),
    activeTaskId: task.id,
    activeRunId: runId,
  });

  broadcast({
    type: 'quota-exhausted',
    taskId: task.id,
    runId,
    reason: result.reason ?? 'rate limited',
    exhaustedAt: new Date().toISOString(),
  });
  broadcast({ type: 'sleeping', taskId: task.id, runId, sleepUntil, usedFallback });
  emitQuotaUpdated();

  // Not always a rate limit any more — a dropped connection pauses the same
  // way — so report what actually happened; these logs are read the morning
  // after, with no other context.
  console.log(
    `[scheduler] paused: ${result.reason ?? 'rate limited'} — sleeping until ${sleepUntil}` +
      (usedFallback ? ' (backoff fallback, no resetsAt)' : ' (from resetsAt)'),
  );
}

function emitTaskUpdated(taskId: string, status: TaskStatus): void {
  const event: WsEvent = { type: 'task-updated', taskId, status, updatedAt: new Date().toISOString() };
  broadcast(event);
}

function emitQuotaUpdated(): void {
  const q = getQuotaState();
  broadcast({
    type: 'quota-updated',
    windowTokensUsed: q.windowTokensUsed,
    windowResetAt: q.windowResetAt,
    sleeping: q.sleeping,
  });
}
