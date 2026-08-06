import { z } from 'zod';

/**
 * Overall lifecycle status of a run. 'paused' = stopped by a Claude rate
 * limit, resumable (see M8 scheduler). 'cancelled' = the owner stopped it
 * deliberately (M12) — distinct from 'failed', which means something went
 * wrong on its own.
 */
export const runStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'halted', 'paused', 'cancelled']);
export type RunStatus = z.infer<typeof runStatusSchema>;

/** Lifecycle status of a single pipeline stage within a run. */
export const stageStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'skipped']);
export type StageStatus = z.infer<typeof stageStatusSchema>;

/** Persisted run record shape (mirrors the `runs` table). */
export interface Run {
  id: string;
  preset: string;
  task: string;
  status: RunStatus;
  tokenBudget: number;
  costBudgetUsd: number;
  tokensUsed: number;
  costUsedUsd: number;
  /**
   * Name of the stage currently in progress or next to run, null once the
   * run reaches a terminal state (completed/failed) or hasn't started any
   * stage yet. Added in M8 for observability — the actual stage-skip-on-
   * resume decision in orchestrator/pipeline.ts is driven by which artifacts
   * already exist for the run, not by this field, so it's safe even if it
   * were ever out of sync.
   */
  currentStage: string | null;
  /** Auto-created pull request for this run's result, when GitHub push is configured. */
  prNumber: number | null;
  prUrl: string | null;
  prBranch: string | null;
  /**
   * When the owner actually landed that PR (M34). Null while it is still open.
   *
   * Separate from clearing prNumber so the link survives the merge — "그때 뭘
   * 올렸더라"는 나중에도 볼 수 있어야 한다. Everything that offers to merge
   * checks this first; without it the button, the briefing row and the
   * assistant's proposal all came back after a refresh and asked the owner to
   * do a thing they had already done.
   */
  prMergedAt: string | null;
  /**
   * Human-readable reason the run most recently paused/failed/was cancelled
   * (M12), e.g. "Connection lost during stage \"pm\"". Null once a run
   * completes cleanly or hasn't hit anything yet. Without this, diagnosing a
   * stuck task meant reading server logs directly — there was no way to tell
   * "waiting on a normal rate limit" from "stuck retrying a real problem"
   * from the dashboard.
   */
  lastPauseReason: string | null;
  createdAt: string;
  updatedAt: string;
}
