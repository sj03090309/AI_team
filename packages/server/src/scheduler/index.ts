import { FOLDER_HEALTH_SOURCE, TASK_ENGINES, type Task, type TaskEngine, type TaskStatus, type WsEvent } from '@aiteam/shared';
import { stageImagesOf } from '../attachments/index.js';
import { config } from '../config.js';
import { getQuotaState, rolloverWindowIfElapsed, updateQuotaState } from '../db/quota.js';
import { onQueueStateChange } from '../db/queue-signal.js';
import { getRun, listRuns, updateRunLastPauseReason, updateRunStatus } from '../db/runs.js';
import {
  findNextTask,
  getTask,
  getTaskWorkHead,
  getTaskWorktreePath,
  holdTaskForPlan,
  lastTaskActivityAt,
  listTasks,
  setTaskIsolatedReason,
  setTaskWorkBranch,
  setTaskWorkHead,
  setTaskWorktreePath,
  updateTask,
} from '../db/tasks.js';
import { listRunCommits } from '../db/run-stages.js';
import { ownerFolderChanges } from '../orchestrator/land-local.js';
import { gitBranchTip, gitHeadSha, gitIsAncestorOfHead } from '../orchestrator/workspace-git.js';
import { branchNameFor } from '../git/github.js';
import { notifyOwner } from '../notify/owner.js';
import { usageGateHeldEngines, usageGateHoldEndsAt } from './usage-gate.js';
import { diskState } from '../power/disk.js';
import { setKeepAwake } from '../power/keep-awake.js';
import { pickRoleToStudy, studyRole } from '../study/index.js';
import { checkFolderHealth, describeOutcome, nextHealthTarget } from '../health/index.js';
import { createRun, runPipeline, type RunPipelineResult } from '../orchestrator/pipeline.js';
import { ensureTaskWorktree } from '../orchestrator/worktree.js';
import { presetForTask } from '../presets/compose.js';
import { broadcast } from '../ws/hub.js';

/**
 * How long an idle scheduler waits before looking again on its own (M60).
 *
 * It used to look every five seconds — two quota reads, the usage gate, a disk
 * check and the next-task queries, around the clock, with nothing queued. Now
 * every change it decides on wakes it at once (db/queue-signal.ts: a task
 * queued, resumed, released, cancelled or finished, an engine put to sleep, a
 * new usage reading or 내 몫 남기기 setting), a rate-limit sleep or yield
 * wakes it exactly when it ends, and this slow look is only for what nothing
 * signals: the disk freeing up, the health check's quiet spell, the study gap.
 */
const IDLE_POLL_MS = 60_000;
/** Never sleep longer than this in one go, guarding against a bogus `resetsAt` from the rate-limit signal. */
const SLEEP_CAP_MS = 24 * 60 * 60_000;
/** Exponential-backoff fallback when a rate limit gives us no usable resetsAt (see handlePause). */
const BACKOFF_STEPS_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000];

let timer: ReturnType<typeof setTimeout> | undefined;
/** When the pending tick is due (epoch ms) — a wake never pushes a sooner one back. */
let timerDueAt = 0;
/** True while tick() runs: what it changes itself it has already seen. */
let ticking = false;
let started = false;
/**
 * Workspaces with a task currently in flight (M12). Replaces the old
 * "exactly one run system-wide" gate (db/runs.findActiveRun(), still used by
 * the legacy manual POST /api/runs endpoint) with "at most one run PER
 * workspace, up to config.maxConcurrentRuns workspaces at once" — two tasks
 * racing `git commit`/`git add -A` in the same checkout would corrupt it, so
 * the same-workspace exclusion is absolute regardless of the concurrency cap.
 * (Ordinary tasks only — an isolated task works in its own worktree, M55.)
 */
const activeWorkspaces = new Set<string>();
/**
 * Every task in flight, isolated or not (M55) — what the concurrency cap
 * counts. activeWorkspaces alone no longer can: an isolated task works in its
 * own git worktree, so it holds a slot but not its folder.
 */
const activeTasks = new Set<string>();
/** True while an idle-time study session is in flight (M16). */
let studying = false;
/**
 * When the last study started. Seeded to boot time so a server that restarts
 * frequently doesn't study on every start — real work should get the first
 * window after a restart.
 */
let lastStudyAt = Date.now();
/**
 * The folder health check in flight (M59), if any — one folder at a time. Its
 * folder sits in activeWorkspaces while it runs, so a task queued there waits
 * the few seconds it takes the check to notice and stop.
 */
let healthCheck: { path: string; abort: AbortController } | null = null;
/** No health check right after a (re)start: that is when the owner is about to queue something. */
const bootedAt = Date.now();
/**
 * Set when a stage reports an authentication error (expired/revoked token).
 * Unlike a rate limit, waiting won't fix it — so the scheduler stops picking
 * up work entirely rather than failing every queued task in a loop. Cleared
 * by restarting the process, or by resumeAfterAuthFix() once the owner has
 * put a fresh token in .env (the dashboard's "다시 시작" button).
 */
/**
 * Engines stopped on a login failure, with what it said and when (M51: per
 * engine — a dead Claude token must not freeze the Codex tasks, or the other
 * way round). Kept so a page opened later can still show it.
 */
const haltedEngines = new Map<TaskEngine, { message: string; at: string }>();
/** Whether the last tick held new tasks back for lack of disk space — logged once per episode. */
let diskHeld = false;

/**
 * Why the scheduler is stopped, if it is (null = running normally).
 *
 * The halt used to exist only as one WebSocket event. A dashboard opened the
 * next morning — the only time anyone looks — never received it, so the
 * queue sat frozen behind a perfectly normal-looking page.
 */
export function getAuthHalt(): { message: string; at: string; engine: TaskEngine } | null {
  for (const engine of TASK_ENGINES) {
    const h = haltedEngines.get(engine);
    if (h) return { ...h, engine };
  }
  return null;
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
  if (haltedEngines.size === 0) return { resumed: false, tokenReloaded: false };
  // Codex keeps its login in its own files and re-reads them every run;
  // only Claude's token lives in this process's environment.
  const tokenReloaded = haltedEngines.has('claude') ? reloadToken() : true;
  haltedEngines.clear();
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
 * then ticks: at once whenever the queue or an engine's state changes (M60,
 * see wakeScheduler), immediately after finishing a task, exactly when a
 * rate-limit sleep or the owner's hours end, and otherwise once a minute.
 */
export function startScheduler(): void {
  if (started) return;
  started = true;
  onQueueStateChange(wakeScheduler);
  recoverOnBoot();
  scheduleNextTick(0);
}

/**
 * Something the scheduler decides on changed — look now (M60). Coalesced: a
 * burst of changes is one tick, and a change tick() makes itself is skipped,
 * since it re-reads the queue as it goes.
 */
export function wakeScheduler(): void {
  if (!started || ticking) return;
  if (timer && timerDueAt <= Date.now()) return;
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
  onQueueStateChange(null);
  haltedEngines.clear();
  healthCheck?.abort.abort();
  healthCheck = null;
  activeWorkspaces.clear();
  activeTasks.clear();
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

  for (const engine of TASK_ENGINES) {
    const q = getQuotaState(engine);
    if (!q.sleeping || !q.sleepUntil) continue;
    if (new Date(q.sleepUntil).getTime() <= Date.now()) {
      updateQuotaState({ sleeping: false, sleepUntil: null }, engine);
      console.log(`[scheduler] boot: ${engine} sleep window already elapsed — resuming now`);
    } else {
      console.log(`[scheduler] boot: ${engine} still rate-limited, sleeping until ${q.sleepUntil}`);
    }
  }
}

function scheduleNextTick(delayMs: number): void {
  if (timer) clearTimeout(timer);
  timerDueAt = Date.now() + delayMs;
  timer = setTimeout(() => {
    timer = undefined;
    tick();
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
function tick(): void {
  if (!started) return;
  let nextMs = IDLE_POLL_MS;
  ticking = true;
  try {
    nextMs = Math.min(nextMs, tickOnce());
  } catch (err) {
    // Never let one bad tick stop the queue for good: look again at the slow pace.
    console.error('[scheduler] tick failed:', err);
  } finally {
    ticking = false;
  }
  scheduleNextTick(nextMs);
}

/** One look at everything; returns how soon the clock alone changes something (ms). */
function tickOnce(): number {
  let nextMs = IDLE_POLL_MS;
  const now = Date.now();
  // Engines that can't take new work right now: rate-limited (until their
  // window resets) or stopped on a login failure (until a person fixes it).
  // Each engine is its own account — one waiting never holds up the other.
  const unavailable = new Set<TaskEngine>(haltedEngines.keys());
  let sleepingAny = false;
  for (const engine of TASK_ENGINES) {
    // Roll the spend counter over first: waking up from a rate limit is
    // exactly the moment a new window begins.
    const q = rolloverWindowIfElapsed(engine);
    if (!q.sleeping) continue;
    const untilMs = q.sleepUntil ? new Date(q.sleepUntil).getTime() : 0;
    if (untilMs > now) {
      unavailable.add(engine);
      sleepingAny = true;
      // Wake exactly when the window reopens, not up to a poll later.
      nextMs = Math.min(nextMs, untilMs - now);
      continue;
    }
    // Wake up.
    updateQuotaState({ sleeping: false, sleepUntil: null }, engine);
    broadcast({ type: 'waking', taskId: q.activeTaskId, runId: q.activeRunId, wokeAt: new Date().toISOString() });
    emitQuotaUpdated();
  }
  // M59: in the owner's hours, past their threshold, no new Claude work starts (see usage-gate.ts).
  // Waiting on the clock like a rate-limit sleep, so the Mac stays up to resume when the hours end.
  const yielding = usageGateHeldEngines();
  for (const engine of yielding) unavailable.add(engine);
  if (yielding.length > 0 && findNextTask() != null) sleepingAny = true;
  const yieldEndsAt = yielding.length > 0 ? usageGateHoldEndsAt() : null;
  if (yieldEndsAt != null) nextMs = Math.min(nextMs, Math.max(0, yieldEndsAt - now));
  const blockedEngines = [...unavailable];

  // Hold the Mac awake for as long as there is real work — including a
  // rate-limit wait, which is exactly when an idle Mac falls asleep and the
  // wake-up timer stops meaning anything (see power/keep-awake.ts). Optional
  // idle study and folder health checks never count.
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
    sleepingAny || activeTasks.size > 0 || (!disk.low && findNextTask([], blockedEngines) != null),
  );

  while (!disk.low && activeTasks.size < config.maxConcurrentRuns) {
    const task = findNextTask([...activeWorkspaces], blockedEngines);
    if (!task) break;
    activeTasks.add(task.id);
    // An isolated task works in its own worktree, so it does not take its
    // folder — see runTaskSlot for what happens if it has to fall back.
    if (!task.isolated) activeWorkspaces.add(task.workspacePath);
    void runTaskSlot(task);
  }

  // Study runs on Claude: never while its window is spent or its login is broken.
  if (!unavailable.has('claude')) maybeStudy();
  // The health check calls no model, so no engine's state matters — only
  // that the queue is empty and the disk has room for a test run.
  if (!disk.low) maybeHealthCheck();

  return nextMs;
}

/**
 * 놀 때 폴더 건강검진 (M59) — see health/index.ts. The default idle-time job:
 * zero tokens, and it only speaks up when a folder's tests or type check are
 * broken.
 *
 * Gated like study — nothing queued, nothing running — plus a quiet spell
 * after the last task moved (or the server started). One folder at a time;
 * the folder is held while it runs, and work queued there stops it (the check
 * watches for that itself).
 */
function maybeHealthCheck(now = Date.now()): void {
  if (!config.healthCheckEnabled) return;
  if (healthCheck) return;
  if (activeTasks.size > 0) return;
  if (findNextTask()) return;
  const last = lastTaskActivityAt();
  const quietSince = Math.max(bootedAt, last ? Date.parse(last) || 0 : 0);
  if (now - quietSince < config.healthCheckIdleMs) return;

  const path = nextHealthTarget({ now, busy: activeWorkspaces, intervalMs: config.healthCheckIntervalMs });
  if (!path) return;
  const abort = new AbortController();
  healthCheck = { path, abort };
  activeWorkspaces.add(path);
  void runHealthCheck(path, abort);
}

async function runHealthCheck(path: string, abort: AbortController): Promise<void> {
  try {
    const outcome = await checkFolderHealth(path, { signal: abort.signal });
    console.log(`[health] ${describeOutcome(path, outcome)}`);
    if (outcome.kind === 'checked' && (outcome.added > 0 || outcome.closed > 0)) {
      broadcast({
        type: 'backlog-updated',
        addedCount: outcome.added,
        source: FOLDER_HEALTH_SOURCE,
        at: new Date().toISOString(),
      });
    }
  } catch (err) {
    // Optional background work: a failure here must never touch the queue.
    console.warn(`[health] 검진 실패: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // Only release what this check still holds — a test teardown may have reset everything since.
    if (healthCheck?.abort === abort) {
      healthCheck = null;
      activeWorkspaces.delete(path);
      // Work queued in this folder while it was held can start now.
      wakeScheduler();
    }
  }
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
  if (activeTasks.size > 0) return;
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

/** Runs one task to completion, then frees its slot (and its folder, if it held it) and tries to fill it again. */
async function runTaskSlot(task: Task): Promise<void> {
  // Ordinary work holds its folder — tick() reserved it. An isolated task
  // doesn't, unless it has to fall back to the shared folder (below).
  let holdsFolder = !task.isolated;
  try {
    let cwd: string | undefined;
    let note: string | undefined;
    if (!task.isolated) {
      // M59-E: the owner left unsaved work in the folder (they work in it by
      // hand too). Running here would sweep it into the team's commits, so the
      // task moves to its own workspace instead and leaves the folder alone.
      const moved = moveOffDirtyFolder(task);
      if (moved && 'cwd' in moved) {
        cwd = moved.cwd;
        // No longer works in the folder, so no longer holds it.
        activeWorkspaces.delete(task.workspacePath);
        holdsFolder = false;
      } else if (moved) {
        note = moved.note;
      }
    } else {
      const prepared = prepareWorktree(task);
      if ('cwd' in prepared) {
        cwd = prepared.cwd;
      } else {
        // The task now works in the shared folder like any other, so it has to
        // take the folder like any other. It is already switched to the
        // ordinary kind in the database, so if the folder is busy it simply
        // goes back to waiting its turn (tick() will not pick it while the
        // folder is held). This runs before the first await, so nothing can
        // take the folder between the check and the claim.
        note = prepared.note;
        if (activeWorkspaces.has(task.workspacePath)) return;
        activeWorkspaces.add(task.workspacePath);
        holdsFolder = true;
      }
    }
    await runTask(task, cwd, note);
  } catch (err) {
    console.error(`[scheduler] task ${task.id} threw unexpectedly:`, err);
    updateTask(task.id, { status: 'failed' });
    emitTaskUpdated(task.id, 'failed');
    // Belt-and-braces: the engine already classifies auth failures, but if one
    // ever escapes as a raw throw we must still stop instead of burning
    // through every remaining task with the same broken credential.
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b401\b|\b403\b|authenticat|unauthor|oauth|token is invalid/i.test(msg)) {
      haltAuth(task.engine, task.id, null, msg);
    }
  } finally {
    activeTasks.delete(task.id);
    if (holdsFolder) activeWorkspaces.delete(task.workspacePath);
    scheduleNextTick(0);
  }
}

/**
 * M55 ①: the git worktree an isolated task runs in — created on its first
 * start, found again when it resumes after a rate-limit sleep or a retry (the
 * path is written down in the database, and the stage commits made so far
 * live on its branch).
 *
 * M59-E: a follow-up of a separate-workspace task whose result is not in the
 * folder yet goes on where that one ended — on the same branch, in the same
 * worktree when it is still there — so it works on top of that result instead
 * of on code that does not have it (see worktreePlan).
 *
 * Never fails the task. When no worktree can be had — not a git repo, no
 * commits yet, the directory next to the repo isn't writable, … — the task is
 * switched back to the ordinary kind for good and runs in the shared folder
 * the way it always did; the reason is logged and shown as the run's note.
 */
function prepareWorktree(task: Task): { cwd: string } | { note: string } {
  const plan = worktreePlan(task);
  const result = ensureTaskWorktree({
    repoPath: task.workspacePath,
    taskId: task.id,
    branch: plan.branch,
    existingPath: plan.existingPath,
    startPoint: plan.startPoint,
  });
  if (result.ok) {
    setTaskWorktreePath(task.id, result.path);
    setTaskWorkBranch(task.id, plan.branch);
    // The folder now belongs to this task: deleting the earlier one must not remove it.
    if (plan.takeOverFrom && getTaskWorktreePath(plan.takeOverFrom) === result.path) {
      setTaskWorktreePath(plan.takeOverFrom, null);
    }
    // Queued to continue an earlier result that has since come into the folder:
    // it simply starts from the folder now, and says nothing about continuing.
    if (plan.continues === false && task.isolatedReason === 'parent') setTaskIsolatedReason(task.id, null);
    console.log(
      `[scheduler] 작업 ${task.id.slice(0, 8)}: ${result.reused ? '기존' : '새'} 작업 폴더에서 해요 — ${result.path} (가지 ${plan.branch}${plan.continues ? ', 앞 작업에 이어서' : ''})`,
    );
    return { cwd: result.path };
  }
  setTaskWorktreePath(task.id, null);
  setTaskWorkBranch(task.id, null);
  setTaskIsolatedReason(task.id, null);
  updateTask(task.id, { isolated: false });
  const note = `따로 떼어낸 작업 폴더를 만들지 못해 원래 폴더에서 차례대로 해요 — ${result.reason}`;
  console.warn(`[scheduler] 작업 ${task.id.slice(0, 8)}: ${note}`);
  return { note };
}

/** A task's own branch name — what the scheduler has always called it. */
function ownBranchName(task: Task): string {
  return branchNameFor(task.prompt.split('\n')[0].slice(0, 60), task.id);
}

interface WorktreePlan {
  branch: string;
  existingPath: string | null;
  /** Where a new branch starts, when not at the folder's HEAD. */
  startPoint?: string;
  /** The earlier task whose worktree this one takes over. */
  takeOverFrom?: string;
  /** Set on a first start: whether it goes on from an unmerged earlier task. */
  continues?: boolean;
}

/**
 * Which branch and folder an isolated task works in.
 *
 * - Started before (a resume or retry): the same ones again.
 * - A follow-up of a separate-workspace task that is not in the owner's folder
 *   yet: that task's branch, if nothing was added on it since it finished —
 *   taking over its worktree; otherwise a branch of its own starting at that
 *   task's result. Either way the earlier result is underneath.
 * - Anything else: a branch of its own from the folder's HEAD.
 */
function worktreePlan(task: Task): WorktreePlan {
  const own = ownBranchName(task);
  const existingPath = getTaskWorktreePath(task.id);
  if (task.runId != null || existingPath) return { branch: task.workBranch ?? own, existingPath };

  const parent = unmergedParent(task);
  if (!parent) return { branch: own, existingPath: null, continues: false };
  const parentHead = getTaskWorkHead(parent.id)!;
  if (gitBranchTip(task.workspacePath, parent.workBranch!) === parentHead) {
    return {
      branch: parent.workBranch!,
      existingPath: getTaskWorktreePath(parent.id),
      takeOverFrom: parent.id,
      continues: true,
    };
  }
  return { branch: own, existingPath: null, startPoint: parentHead, continues: true };
}

/** The earlier task this one continues, when its result is on a branch and not yet in the folder. */
function unmergedParent(task: Task): Task | null {
  if (!task.parentTaskId) return null;
  const parent = getTask(task.parentTaskId);
  if (!parent?.workBranch || parent.workspacePath !== task.workspacePath) return null;
  const run = parent.runId ? getRun(parent.runId) : undefined;
  if (!run || run.prMergedAt) return null;
  const head = getTaskWorkHead(parent.id);
  if (!head) return null;
  try {
    // Brought in by hand already (the owner merged the branch themselves).
    if (gitIsAncestorOfHead(task.workspacePath, head)) return null;
  } catch {
    return null;
  }
  return parent;
}

/**
 * M59-E: an ordinary task whose folder holds the owner's unsaved changes runs
 * in a worktree of its own instead — from then on it is a separate-workspace
 * task like any other, and its result comes in through 내 폴더에 반영. Returns
 * null when the folder is clean (or git can't say: the run's own folder check
 * deals with that), a note when no worktree could be had and it has to run in
 * the folder after all (the pipeline then fences the owner's changes off in
 * their own baseline commit, as it always did).
 *
 * Checked once, just before the run starts. Edits the owner makes in the folder
 * while an ordinary task is already running there still end up in that task's
 * commits — which is why new tasks default to their own workspace.
 */
function moveOffDirtyFolder(task: Task): { cwd: string } | { note: string } | null {
  const changes = ownerFolderChanges(task.workspacePath);
  if (!changes || changes.length === 0) return null;

  // A run that already committed here and resumes: its commits must be under
  // the new branch. HEAD has them unless the owner switched branches since.
  let startPoint: string | undefined;
  if (task.runId) {
    const commits = listRunCommits(task.runId);
    const last = commits[commits.length - 1]?.sha;
    try {
      if (last && !gitIsAncestorOfHead(task.workspacePath, last)) startPoint = last;
    } catch {
      startPoint = undefined;
    }
  }
  const branch = ownBranchName(task);
  const result = ensureTaskWorktree({ repoPath: task.workspacePath, taskId: task.id, branch, startPoint });
  if (!result.ok) {
    const note = `폴더에 저장 안 된 변경이 있었지만 따로 작업 공간을 만들지 못해서, 그 변경을 먼저 따로 저장(커밋)해 두고 원래 폴더에서 했어요 — ${result.reason}`;
    console.warn(`[scheduler] 작업 ${task.id.slice(0, 8)}: ${note}`);
    return { note };
  }
  updateTask(task.id, { isolated: true });
  setTaskWorktreePath(task.id, result.path);
  setTaskWorkBranch(task.id, branch);
  setTaskIsolatedReason(task.id, 'dirty-folder');
  console.log(
    `[scheduler] 작업 ${task.id.slice(0, 8)}: 폴더에 저장 안 된 변경 ${changes.length}개가 있어서, 건드리지 않게 따로 작업 공간에서 해요 — ${result.path} (가지 ${branch})`,
  );
  return { cwd: result.path };
}

/** The commit a separate-workspace task ended at — what 내 폴더에 반영 merges (M59-E). */
function recordWorkHead(taskId: string, cwd: string): void {
  try {
    setTaskWorkHead(taskId, gitHeadSha(cwd));
  } catch (err) {
    console.warn(`[scheduler] 작업 ${taskId.slice(0, 8)}: 끝난 커밋을 기록하지 못했어요 — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Stop the whole scheduler on a credential failure. Waiting cannot fix a dead
 * token, so continuing would just mark every remaining task failed — the exact
 * overnight wipe-out this guard exists to prevent.
 */
function haltAuth(engine: TaskEngine, taskId: string | null, runId: string | null, message: string): void {
  if (haltedEngines.has(engine)) return;
  haltedEngines.set(engine, { message, at: new Date().toISOString() });
  // If that was the last engine able to work, nothing can run until a person
  // fixes a login — no reason to keep the machine up all night for it.
  if (haltedEngines.size === TASK_ENGINES.length) setKeepAwake(false);
  broadcast({
    type: 'auth-error',
    taskId,
    runId,
    message,
    occurredAt: new Date().toISOString(),
  });
  const fix =
    engine === 'codex'
      ? '터미널에서 codex login으로 ChatGPT 계정에 다시 로그인한 뒤 화면의 "다시 시작"을 누르세요.'
      : 'claude setup-token으로 새 열쇠를 받아 .env의 CLAUDE_CODE_OAUTH_TOKEN에 넣고 화면의 "다시 시작"을 누르세요.';
  console.error(`[scheduler] ${engine} 로그인 문제로 ${engine} 작업을 멈췄어요 — ${message}\n  ${fix}`);
  // The worst overnight outcome there is: this engine's queue is stalled and
  // only a human can start it again.
  notifyOwner(
    engine === 'codex' ? 'Codex 로그인이 풀렸어요' : '로그인이 풀렸어요',
    engine === 'codex' ? 'codex login으로 다시 로그인해야 이어서 할 수 있어요 🔑' : '열쇠를 다시 발급해야 이어서 할 수 있어요 🔑',
    { sound: true },
  );
}

async function runTask(task: Task, cwd?: string, note?: string): Promise<void> {
  // 'auto' composes a pipeline from the owner's request (M59: a follow-up's
  // new words, not its carried-over context). Deterministic for a given task,
  // so a resumed task rebuilds the identical stage list.
  const preset = presetForTask(task);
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
  // Why an isolated task is running in the shared folder (see prepareWorktree).
  if (note) updateRunLastPauseReason(runId, note);

  const result = await runPipeline({
    runId,
    task: task.prompt,
    request: task.request ?? undefined,
    preset,
    workspacePath: task.workspacePath,
    cwd,
    onEvent: broadcast,
    engine: task.engine,
    holdAfterPlan: task.planFirst === true,
    // M59: the pictures the owner attached to this task.
    images: stageImagesOf(task.id),
  });

  // M59-E: where a separate-workspace result ends — what 내 폴더에 반영 merges
  // and what a follow-up continues from. Rejected work counts too: accepting it
  // as it is makes it mergeable without another run.
  if (cwd && result.status === 'completed') recordWorkHead(task.id, cwd);

  // Stopped for the owner, not for a rate limit (M55-④): no sleep, no backoff,
  // and — through the hold — no automatic resume until they approve.
  if (result.status === 'paused' && result.hold) {
    holdForOwner(task);
    return;
  }

  if (result.status === 'paused') {
    handlePause(task, runId, result);
    return;
  }

  if (result.status === 'failed' && result.authError) {
    updateTask(task.id, { status: 'failed' });
    haltAuth(task.engine, task.id, runId, result.reason ?? 'authentication failed');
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

  // 'needs-review' (M17): the pipeline finished every stage, but something —
  // the lead's verdict, a broken test (M62: see orchestrator/verification.ts) —
  // still needs the owner. Not a failure — the work exists and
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
    updateQuotaState({ consecutiveFailures: 0 }, task.engine);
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
    const unproven = result.level === 'unverified' ? ' (테스트로는 확인 못 했어요)' : '';
    notifyOwner(label, `일을 다 끝냈어요 ✅${unproven}`, { taskId: task.id });
  } else if (finalStatus === 'needs-review') {
    // No sound: nothing is broken and nothing is blocked — it just wants eyes.
    notifyOwner(label, result.notice ?? '다 했지만 팀장이 수정을 요구했어요 — 확인해 주세요 👀', { taskId: task.id });
  } else {
    notifyOwner(label, '일이 실패했어요 — 확인해 주세요', { sound: true, taskId: task.id });
  }

  emitQuotaUpdated();
}

/**
 * Parks a task on the owner's plan approval (M55-④). The hold is what keeps
 * findNextTask() from handing it back (see db/tasks.ts) — it survives restarts
 * because it lives on the row, not in this process.
 */
function holdForOwner(task: Task): void {
  const held = holdTaskForPlan(task.id);
  if (!held) {
    // Removed from the list while its planner was working; nothing left to hold.
    console.warn(`[scheduler] task ${task.id}: 계획 확인을 기다리려 했지만 작업이 목록에서 사라졌어요`);
    return;
  }
  emitTaskUpdated(task.id, 'paused');
  console.log(`[scheduler] task ${task.id}: 기획이 끝나 오너의 계획 승인을 기다려요`);
  // Overnight nobody is watching the page; this is the one task state that
  // needs a person before anything else can happen to it. No sound — it is a
  // request, not a failure.
  notifyOwner(taskLabel(task), '계획이 나왔어요 — 읽어 보고 승인해 주세요 📝', { taskId: task.id });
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
  // The engine already sleeps (a sibling run put it there) and this pause brings
  // no reset time of its own: nothing new was learned. Leave the wake time and
  // whose sleep it is as they are — this task just waits for the same wake.
  if (!result.resetsAt && getQuotaState(task.engine).sleeping) {
    updateTask(task.id, { status: 'paused' });
    emitTaskUpdated(task.id, 'paused');
    console.log(`[scheduler] paused: ${result.reason ?? 'rate limited'} — the engine is already sleeping`);
    return;
  }

  const now = Date.now();
  let sleepUntilMs: number;
  let usedFallback: boolean;

  if (result.resetsAt) {
    sleepUntilMs = result.resetsAt * 1000;
    usedFallback = false;
    updateQuotaState(
      {
        consecutiveFailures: 0,
        windowResetAt: new Date(result.resetsAt * 1000).toISOString(),
      },
      task.engine,
    );
  } else {
    const q = getQuotaState(task.engine);
    const n = q.consecutiveFailures + 1;
    sleepUntilMs = now + BACKOFF_STEPS_MS[Math.min(n - 1, BACKOFF_STEPS_MS.length - 1)];
    usedFallback = true;
    updateQuotaState({ consecutiveFailures: n }, task.engine);
  }

  // Clamp: never before now (a resetsAt already in the past → wake next tick),
  // never past the safety cap.
  sleepUntilMs = Math.max(now, Math.min(sleepUntilMs, now + SLEEP_CAP_MS));
  const sleepUntil = new Date(sleepUntilMs).toISOString();

  updateTask(task.id, { status: 'paused' });
  // Only this task's engine sleeps (M51) — the other keeps working.
  updateQuotaState(
    {
      sleeping: true,
      sleepUntil,
      lastRateLimitAt: new Date().toISOString(),
      activeTaskId: task.id,
      activeRunId: runId,
    },
    task.engine,
  );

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
