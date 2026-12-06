import { randomUUID } from 'node:crypto';
import { DEFAULT_TASK_ENGINE, type ModelTier, type Run, type TaskEngine } from '@aiteam/shared';
import type { StageUsage } from '../engine/claude-agent.js';
import { insertLedgerEntry, type LedgerEntry } from '../db/ledger.js';
import { incrementWindowTokens } from '../db/quota.js';
import { getRun, updateRunUsage } from '../db/runs.js';

export interface RecordUsageInput {
  runId: string;
  /** Whose usage window this spend counts against (M51). Claude by default. */
  engine?: TaskEngine;
  artifactId?: string | null;
  agent: string;
  modelTier: ModelTier;
  modelId: string;
  usage: StageUsage;
  /**
   * Notional USD cost as reported by the Claude Agent SDK's result message.
   * Informational only — this is a Pro/Max subscription login (marginal
   * cost $0), not metered API billing, so it is stored for display/history
   * but never used to gate or halt a run (see M6 delta: dollar-budget halt
   * removed, token accounting only).
   */
  totalCostUsd: number;
}

export interface RecordUsageResult {
  ledgerEntry: LedgerEntry;
  run: Run;
}

/**
 * Records one ledger row per agentic stage session and increments the run's
 * token/cost totals for observability. This is the pipeline's entire
 * "wallet" now — no budget check/downgrade/halt decision exists anymore
 * (M2–M5's dollar-threshold pre-stage gate was removed in M6, since real
 * throttling now comes from Claude's own rate limits, observed live via
 * engine/claude-agent.ts's `rateLimit` signal instead of estimated ahead of
 * time).
 */
export function recordUsage(input: RecordUsageInput): RecordUsageResult {
  const ledgerEntry = insertLedgerEntry({
    id: randomUUID(),
    runId: input.runId,
    artifactId: input.artifactId ?? null,
    agent: input.agent,
    model: input.modelId,
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    cacheReadTokens: input.usage.cacheReadTokens,
    cacheWriteTokens: input.usage.cacheWriteTokens,
    costUsd: input.totalCostUsd,
  });

  const run = getRun(input.runId);
  if (!run) {
    throw new Error(`recordUsage: run ${input.runId} not found`);
  }

  const totalTokens =
    input.usage.inputTokens +
    input.usage.outputTokens +
    input.usage.cacheReadTokens +
    input.usage.cacheWriteTokens;
  const tokensUsed = run.tokensUsed + totalTokens;
  const costUsedUsd = run.costUsedUsd + input.totalCostUsd;
  updateRunUsage(input.runId, tokensUsed, costUsedUsd);

  // M8: every stage call counts toward the current Claude rate-limit window,
  // regardless of whether the call itself succeeded, was rate-limited, or
  // errored — tokens were spent either way. See db/quota.ts.
  incrementWindowTokens(totalTokens, input.engine ?? DEFAULT_TASK_ENGINE);

  return { ledgerEntry, run: { ...run, tokensUsed, costUsedUsd } };
}
