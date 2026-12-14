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
  // rowid breaks a same-millisecond tie: what an approval covers depends on the order (M62).
  const rows = getDb()
    .prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(runId) as ArtifactRow[];
  return rows.map(rowToArtifact);
}

/**
 * Removes a run's artifacts of the given types (M55-⑦ rollback). A stage counts
 * as done while its artifact exists, so dropping these is what makes the
 * stages that were rolled back run again on 다시 시도.
 */
export function deleteArtifactsByTypes(runId: string, types: ArtifactType[]): number {
  const unique = [...new Set(types)];
  if (unique.length === 0) return 0;
  const placeholders = unique.map(() => '?').join(', ');
  return getDb()
    .prepare(`DELETE FROM artifacts WHERE run_id = ? AND type IN (${placeholders})`)
    .run(runId, ...unique).changes;
}
