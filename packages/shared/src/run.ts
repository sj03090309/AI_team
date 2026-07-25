import { z } from 'zod';

/** Overall lifecycle status of a run. 'paused' = stopped by a Claude rate limit, resumable (see M8 scheduler). */
export const runStatusSchema = z.enum(['queued', 'running', 'completed', 'failed', 'halted', 'paused']);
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
  createdAt: string;
  updatedAt: string;
}
