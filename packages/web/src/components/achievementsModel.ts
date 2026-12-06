import type { Task } from '@aiteam/shared';

/** What a finished-work summary needs from a task's run. */
export type RunPr = { prMergedAt: string | null };

export interface FolderCount {
  /** Full path — the key, and the tooltip. */
  path: string;
  /** Last path segment — what the owner calls the project. */
  name: string;
  count: number;
}

export interface AchievementStats {
  /** Tasks that ended 'completed'. */
  finished: number;
  /** Finished tasks whose pull request was landed (the run says when). */
  prMerged: number;
  /** Tasks completed within the last 7 days, by the task's last update. */
  last7Days: number;
  /** Folders with the most finished tasks, at most five. */
  byFolder: FolderCount[];
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const TOP_FOLDERS = 5;

/**
 * The "성과" numbers, counted from the task list and its runs and nothing else
 * — no estimates, no totals the server never sent. A task's last update is the
 * best "when it finished" the list carries: a completed task is not edited
 * again, so its updatedAt is the moment it completed.
 */
export function computeAchievements(
  tasks: readonly Task[],
  runs: Record<string, RunPr>,
  now: number,
): AchievementStats {
  const done = tasks.filter((t) => t.status === 'completed');
  const byPath = new Map<string, number>();
  for (const t of done) byPath.set(t.workspacePath, (byPath.get(t.workspacePath) ?? 0) + 1);

  return {
    finished: done.length,
    prMerged: done.filter((t) => t.runId && runs[t.runId]?.prMergedAt).length,
    last7Days: done.filter((t) => now - new Date(t.updatedAt).getTime() <= WEEK_MS).length,
    byFolder: [...byPath.entries()]
      .map(([path, count]) => ({
        path,
        name: path.split('/').filter(Boolean).pop() ?? path,
        count,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, TOP_FOLDERS),
  };
}

/** A text bar: `count` out of `max` in `cells` cells, at least one cell for a non-zero count. */
export function textBar(count: number, max: number, cells = 12): string {
  if (count <= 0 || max <= 0) return '░'.repeat(cells);
  const filled = Math.min(cells, Math.max(1, Math.round((count / max) * cells)));
  return '█'.repeat(filled) + '░'.repeat(cells - filled);
}
