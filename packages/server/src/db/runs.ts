import type { Run, RunStatus } from '@aiteam/shared';
import { getDb } from './index.js';

interface RunRow {
  id: string;
  preset: string;
  task: string;
  status: RunStatus;
  token_budget: number;
  cost_budget_usd: number;
  tokens_used: number;
  cost_used_usd: number;
  current_stage: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_branch: string | null;
  pr_merged_at: string | null;
  last_pause_reason: string | null;
  created_at: string;
  updated_at: string;
}

function rowToRun(row: RunRow): Run {
  return {
    id: row.id,
    preset: row.preset,
    task: row.task,
    status: row.status,
    tokenBudget: row.token_budget,
    costBudgetUsd: row.cost_budget_usd,
    tokensUsed: row.tokens_used,
    costUsedUsd: row.cost_used_usd,
    currentStage: row.current_stage,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    prBranch: row.pr_branch,
    prMergedAt: row.pr_merged_at,
    lastPauseReason: row.last_pause_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateRunInput {
  id: string;
  preset: string;
  task: string;
  tokenBudget: number;
  costBudgetUsd: number;
}

export function insertRun(input: CreateRunInput): Run {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, tokens_used, cost_used_usd, current_stage, created_at, updated_at)
       VALUES (@id, @preset, @task, 'queued', @tokenBudget, @costBudgetUsd, 0, 0, NULL, @createdAt, @updatedAt)`,
    )
    .run({ ...input, createdAt: now, updatedAt: now });
  return getRun(input.id)!;
}

export function getRun(id: string): Run | undefined {
  const row = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
  return row ? rowToRun(row) : undefined;
}

export function listRuns(): Run[] {
  const rows = getDb().prepare('SELECT * FROM runs ORDER BY created_at DESC').all() as RunRow[];
  return rows.map(rowToRun);
}

export function updateRunStatus(id: string, status: RunStatus): void {
  getDb()
    .prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), id);
}

export function updateRunUsage(id: string, tokensUsed: number, costUsedUsd: number): void {
  getDb()
    .prepare('UPDATE runs SET tokens_used = ?, cost_used_usd = ?, updated_at = ? WHERE id = ?')
    .run(tokensUsed, costUsedUsd, new Date().toISOString(), id);
}

/** Sets which stage is currently in progress/next up, for observability (see Run.currentStage doc comment). Pass null to clear it (e.g. on completion). */
export function updateRunCurrentStage(id: string, stage: string | null): void {
  getDb()
    .prepare('UPDATE runs SET current_stage = ?, updated_at = ? WHERE id = ?')
    .run(stage, new Date().toISOString(), id);
}

/**
 * Returns the currently active run (status 'queued' or 'running'), if any.
 * Used to enforce the MVP's "one run at a time" policy before starting a new one.
 */
export function findActiveRun(): Run | undefined {
  const row = getDb()
    .prepare("SELECT * FROM runs WHERE status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1")
    .get() as RunRow | undefined;
  return row ? rowToRun(row) : undefined;
}

/**
 * Raises a run's token allowance. Used only by the retry flow (M13): a run
 * stopped by the runaway-budget guard is already past its cap, so resuming it
 * unchanged would trip the same check on its very first stage and fail again
 * immediately. Clicking "다시 시도" IS the owner saying "spend more on this",
 * so the retry grants fresh headroom rather than silently resetting
 * `tokens_used` (which would throw away real spend accounting).
 */
export function updateRunTokenBudget(id: string, tokenBudget: number): void {
  getDb()
    .prepare('UPDATE runs SET token_budget = ?, updated_at = ? WHERE id = ?')
    .run(tokenBudget, new Date().toISOString(), id);
}

/**
 * Several runs in one query, keyed by id.
 *
 * The briefing and the assistant both walk the task list and want each task's
 * run — one getRun() per row is a query per task, on a path that runs on every
 * WebSocket event. One statement instead.
 */
export function getRunsByIds(ids: string[]): Map<string, Run> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const placeholders = unique.map(() => '?').join(', ');
  const rows = getDb()
    .prepare(`SELECT * FROM runs WHERE id IN (${placeholders})`)
    .all(...unique) as RunRow[];
  return new Map(rows.map((r) => [r.id, rowToRun(r)]));
}

/** Records why a run most recently paused/failed/was cancelled — see Run.lastPauseReason. */
export function updateRunLastPauseReason(id: string, reason: string | null): void {
  getDb()
    .prepare('UPDATE runs SET last_pause_reason = ?, updated_at = ? WHERE id = ?')
    .run(reason, new Date().toISOString(), id);
}

/** Records the pull request opened for a finished run (see git/github.ts). */
export function updateRunPr(
  id: string,
  pr: { number: number; url: string; branch: string },
): void {
  getDb()
    .prepare(
      'UPDATE runs SET pr_number = @number, pr_url = @url, pr_branch = @branch, pr_merged_at = NULL, updated_at = @now WHERE id = @id',
    )
    .run({ id, number: pr.number, url: pr.url, branch: pr.branch, now: new Date().toISOString() });
}

/**
 * Records that the owner landed this run's PR (M34).
 *
 * The merge route used to reply "merged: true" and write nothing down, so the
 * only place the merge existed was GitHub. Every surface that reads runs —
 * the queue's button, the briefing's "올리면 끝" row, the assistant's merge
 * proposal — kept seeing an open PR and kept offering to merge it again.
 */
export function markRunPrMerged(id: string, at = new Date().toISOString()): void {
  getDb()
    .prepare('UPDATE runs SET pr_merged_at = @at, updated_at = @at WHERE id = @id')
    .run({ id, at });
}
