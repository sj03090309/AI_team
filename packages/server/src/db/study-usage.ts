import { randomUUID } from 'node:crypto';
import { getDb } from './index.js';

/**
 * M60: what idle-time study spent, one row per session — the ledger's columns
 * without its run, because a study is not a run (see schema.sql study_usage).
 */
export interface StudyUsageInput {
  role: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

export function insertStudyUsage(input: StudyUsageInput): void {
  getDb()
    .prepare(
      `INSERT INTO study_usage (id, role, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at)
       VALUES (@id, @role, @model, @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @costUsd, @createdAt)`,
    )
    .run({ ...input, id: randomUUID(), createdAt: new Date().toISOString() });
}

/** `costUsd` is notional (a subscription login), like the ledger's. */
export interface StudyUsageSummary {
  sessions: number;
  tokens: number;
  costUsd: number;
}

/** Every study session so far, added up. */
export function studyUsageSummary(): StudyUsageSummary {
  const row = getDb()
    .prepare(
      `SELECT COUNT(*) AS sessions,
              COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM study_usage`,
    )
    .get() as StudyUsageSummary;
  return { sessions: row.sessions, tokens: row.tokens, costUsd: row.costUsd };
}
