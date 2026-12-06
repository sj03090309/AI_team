import { getDb } from './index.js';

export interface LedgerEntry {
  id: string;
  runId: string;
  artifactId: string | null;
  agent: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  createdAt: string;
}

interface LedgerRow {
  id: string;
  run_id: string;
  artifact_id: string | null;
  agent: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  created_at: string;
}

function rowToLedgerEntry(row: LedgerRow): LedgerEntry {
  return {
    id: row.id,
    runId: row.run_id,
    artifactId: row.artifact_id,
    agent: row.agent,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    costUsd: row.cost_usd,
    createdAt: row.created_at,
  };
}

export interface CreateLedgerEntryInput {
  id: string;
  runId: string;
  artifactId?: string | null;
  agent: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
}

export function insertLedgerEntry(input: CreateLedgerEntryInput): LedgerEntry {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO ledger (id, run_id, artifact_id, agent, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, created_at)
       VALUES (@id, @runId, @artifactId, @agent, @model, @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @costUsd, @createdAt)`,
    )
    .run({
      id: input.id,
      runId: input.runId,
      artifactId: input.artifactId ?? null,
      agent: input.agent,
      model: input.model,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens ?? 0,
      cacheWriteTokens: input.cacheWriteTokens ?? 0,
      costUsd: input.costUsd,
      createdAt: now,
    });
  return getLedgerEntry(input.id)!;
}

/**
 * Ties a stage's ledger row to the artifact the stage produced (M60). The row
 * is written as soon as the session ends — before anyone knows whether it
 * produced anything — so the link is filled in afterwards, and a session that
 * stopped part-way keeps a null link: that is how "spent, produced nothing"
 * shows up in the ledger.
 */
export function setLedgerArtifactId(id: string, artifactId: string): void {
  getDb().prepare('UPDATE ledger SET artifact_id = ? WHERE id = ?').run(artifactId, id);
}

export function getLedgerEntry(id: string): LedgerEntry | undefined {
  const row = getDb().prepare('SELECT * FROM ledger WHERE id = ?').get(id) as
    | LedgerRow
    | undefined;
  return row ? rowToLedgerEntry(row) : undefined;
}

export function listLedgerByRun(runId: string): LedgerEntry[] {
  const rows = getDb()
    .prepare('SELECT * FROM ledger WHERE run_id = ? ORDER BY created_at ASC')
    .all(runId) as LedgerRow[];
  return rows.map(rowToLedgerEntry);
}
