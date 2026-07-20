import type { Artifact, ArtifactType } from '@aiteam/shared';
import { getDb } from './index.js';

interface ArtifactRow {
  id: string;
  run_id: string;
  type: ArtifactType;
  produced_by: string;
  parent_ids: string;
  payload: string;
  created_at: string;
}

function rowToArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    runId: row.run_id,
    type: row.type,
    producedBy: row.produced_by,
    parentIds: JSON.parse(row.parent_ids) as string[],
    createdAt: row.created_at,
    payload: JSON.parse(row.payload) as unknown,
  };
}

export interface CreateArtifactInput {
  id: string;
  runId: string;
  type: ArtifactType;
  producedBy: string;
  parentIds: string[];
  payload: unknown;
}

export function insertArtifact(input: CreateArtifactInput): Artifact {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO artifacts (id, run_id, type, produced_by, parent_ids, payload, created_at)
       VALUES (@id, @runId, @type, @producedBy, @parentIds, @payload, @createdAt)`,
    )
    .run({
      id: input.id,
      runId: input.runId,
      type: input.type,
      producedBy: input.producedBy,
      parentIds: JSON.stringify(input.parentIds),
      payload: JSON.stringify(input.payload),
      createdAt: now,
    });
  return getArtifact(input.id)!;
}

export function getArtifact(id: string): Artifact | undefined {
  const row = getDb().prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as
    | ArtifactRow
    | undefined;
  return row ? rowToArtifact(row) : undefined;
}

export function listArtifactsByRun(runId: string): Artifact[] {
  const rows = getDb()
    .prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC')
    .all(runId) as ArtifactRow[];
  return rows.map(rowToArtifact);
}
