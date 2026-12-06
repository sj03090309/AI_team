import { needsLanding, type Task } from '@aiteam/shared';
import { listBacklog } from '../db/backlog.js';
import { rolloverWindowIfElapsed } from '../db/quota.js';
import { getRunsByIds } from '../db/runs.js';
import { listBlockedTaskIds, listTasks } from '../db/tasks.js';
import { getLessons } from '../owner/lessons.js';
import { listAllTrends } from '../owner/trends.js';

/**
 * "없는 동안 이런 일이 있었습니다" — the report the dashboard leads with.
 *
 * Everything in here was already on screen somewhere: a status chip in the
 * queue, a count in a card, a row in a collapsed panel. But it was the owner's
 * job to open the page, read four panels and work out what it added up to.
 * That is the difference between an instrument panel and an assistant: the
 * assistant tells you what happened and what you need to do about it, without
 * being asked.
 *
 * Assembled entirely from stored state — no model call, so it is instant,
 * free, and works while the quota window is exhausted (exactly when the owner
 * most wants to know what is going on).
 */

export interface BriefingItem {
  taskId: string;
  title: string;
  workspace: string;
  /** Why it wants attention — the run's recorded reason, when there is one. */
  reason: string | null;
  /**
   * The run behind this row, when there is one (M45).
   *
   * Needed because the briefing stopped being a list you read and became a
   * list you act on: landing a finished PR is keyed by run, not by task. Null
   * for rows with no run yet (a task blocked before it ever started).
   */
  runId: string | null;
}

export interface Briefing {
  /** ISO time this report covers from; null = everything (first ever visit). */
  since: string | null;
  generatedAt: string;

  /** Things only the owner can resolve, in the order they should be looked at. */
  needsYou: {
    /** Finished, but the reviewer still wants changes. */
    needsReview: BriefingItem[];
    /** Stopped and not going to restart on its own. */
    failed: BriefingItem[];
    /** Held back because something earlier in the same folder failed. */
    blocked: BriefingItem[];
    /** Approved work waiting for the one-click merge — a PR, or 내 폴더에 반영 (M59-E). */
    readyToMerge: BriefingItem[];
  };

  /** What the team got done while the owner was away. */
  done: BriefingItem[];

  /** What is happening right now. */
  now: {
    running: BriefingItem[];
    waiting: number;
    sleeping: boolean;
    sleepUntil: string | null;
    windowTokensUsed: number;
  };

  /** How the team got better — the quiet payoff of leaving it running. */
  grew: {
    newLessons: number;
    /** Lessons the team has now learned more than once — the recurring misses. */
    repeatedLessons: number;
    studiedRoles: string[];
  };

  /** Suggestions the team filed and nobody has answered yet. */
  suggestions: number;
}

function titleOf(task: Task): string {
  const raw = task.title?.trim() || task.prompt.split('\n')[0];
  return raw.length > 60 ? `${raw.slice(0, 59)}…` : raw;
}

function folderOf(task: Task): string {
  return task.workspacePath.split('/').filter(Boolean).pop() ?? task.workspacePath;
}

function toItem(task: Task, withReason: boolean, runs: RunLookup): BriefingItem {
  return {
    taskId: task.id,
    title: titleOf(task),
    workspace: folderOf(task),
    reason: withReason && task.runId ? (runs.get(task.runId)?.lastPauseReason ?? null) : null,
    runId: task.runId,
  };
}

/** Runs for the tasks in this report, fetched once rather than per row. */
type RunLookup = ReturnType<typeof getRunsByIds>;

/**
 * Builds the report.
 *
 * `since` is when the owner last looked. Anything that changed after it is
 * "news"; everything else is only reported if it still needs an answer — a
 * task that failed three days ago and is still failed is not news, but it is
 * absolutely still the owner's problem, so it stays in `needsYou`.
 */
export function buildBriefing(since: string | null): Briefing {
  const tasks = listTasks();
  const blockedIds = listBlockedTaskIds();
  const quota = rolloverWindowIfElapsed();
  // One query for every run this report touches — walking the task list with
  // a getRun() each meant a query per task, on a path that reruns on every
  // WebSocket event.
  const runs = getRunsByIds(tasks.map((t) => t.runId).filter((id): id is string => id != null));

  const isNew = (t: Task) => since == null || t.updatedAt > since;

  const needsReview = tasks.filter((t) => t.status === 'needs-review');
  const failed = tasks.filter((t) => t.status === 'failed');
  const blocked = tasks.filter((t) => blockedIds.has(t.id));
  const running = tasks.filter((t) => t.status === 'running');

  // Approved and pushed, waiting on the human's one click. Reading the run row
  // is the only way to know a PR exists (see runs.pr_number). Already-merged
  // runs are excluded (M34): without that check this row survived the merge
  // and the briefing kept opening with work the owner had already finished.
  // M59-E: or finished in a separate workspace and waiting for 내 폴더에 반영.
  const readyToMerge = tasks.filter((t) => needsLanding(t, t.runId ? runs.get(t.runId) : undefined, tasks));

  const lessons = getLessons();
  const trends = listAllTrends();

  return {
    since,
    generatedAt: new Date().toISOString(),

    needsYou: {
      needsReview: needsReview.map((t) => toItem(t, true, runs)),
      failed: failed.map((t) => toItem(t, true, runs)),
      blocked: blocked.map((t) => toItem(t, false, runs)),
      readyToMerge: readyToMerge.map((t) => toItem(t, false, runs)),
    },

    // Only newly finished work — a list of everything ever completed is a
    // history, not a briefing.
    done: tasks.filter((t) => t.status === 'completed' && isNew(t)).map((t) => toItem(t, false, runs)),

    now: {
      running: running.map((t) => toItem(t, false, runs)),
      waiting: tasks.filter((t) => t.status === 'pending' && !blockedIds.has(t.id)).length,
      sleeping: quota.sleeping,
      sleepUntil: quota.sleepUntil,
      windowTokensUsed: quota.windowTokensUsed,
    },

    grew: {
      newLessons: lessons.filter((l) => since == null || l.at > since).length,
      // Re-learned while the owner was away — news. The all-time total sat in
      // amber on every visit and never changed, so it said nothing.
      repeatedLessons: lessons.filter((l) => l.hits > 1 && (since == null || l.at > since)).length,
      studiedRoles: trends.filter((t) => since == null || t.studiedAt > since).map((t) => t.role),
    },

    suggestions: listBacklog().length,
  };
}

/** True when there is anything at all worth interrupting the owner about. */
export function briefingHasNews(b: Briefing): boolean {
  const n = b.needsYou;
  return (
    n.needsReview.length > 0 ||
    n.failed.length > 0 ||
    n.blocked.length > 0 ||
    n.readyToMerge.length > 0 ||
    b.done.length > 0 ||
    b.now.running.length > 0 ||
    b.grew.newLessons > 0 ||
    b.grew.studiedRoles.length > 0
  );
}
