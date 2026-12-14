import type { RunVerification } from '@aiteam/shared';
import type { RetryPassKind } from './run-stages.js';
import { getDb } from './index.js';

/**
 * M62: what was checked before a run was called done — one row per run, written
 * when it ends (orchestrator/verification.ts builds it). Beside the record the
 * owner reads, the passes a 다시 시도 has to open for what it found.
 */

export function saveVerification(record: RunVerification, retry: readonly RetryPassKind[]): void {
  getDb()
    .prepare('INSERT OR REPLACE INTO run_verifications (run_id, json, retry_json, created_at) VALUES (?, ?, ?, ?)')
    .run(record.runId, JSON.stringify(record), JSON.stringify(retry), record.createdAt);
}

function read(runId: string): { json: string; retry_json: string } | undefined {
  return getDb().prepare('SELECT json, retry_json FROM run_verifications WHERE run_id = ?').get(runId) as
    | { json: string; retry_json: string }
    | undefined;
}

/** A damaged row reads as "no record" — and says so in the log. */
function parse<T>(text: string | undefined, fallback: T, runId: string): T {
  if (text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    console.warn(`[verification] 저장된 검증 기록을 읽지 못했어요 (run ${runId}): ${err instanceof Error ? err.message : String(err)}`);
    return fallback;
  }
}

export function getVerification(runId: string): RunVerification | null {
  return parse<RunVerification | null>(read(runId)?.json, null, runId);
}

export function getVerificationRetry(runId: string): RetryPassKind[] {
  return parse<RetryPassKind[]>(read(runId)?.retry_json, [], runId);
}

/** The work is about to change (another pass, a rollback): the record describes something else now. */
export function deleteVerification(runId: string): void {
  getDb().prepare('DELETE FROM run_verifications WHERE run_id = ?').run(runId);
}
