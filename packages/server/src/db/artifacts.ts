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

/**
 * Removes a run's rework artifact so the engineer can have another pass (M44).
 *
 * The one-rework-per-run cap exists to stop the pipeline ping-ponging between
 * reviewer and engineer unattended — that is how a night's quota disappears.
 * It was never meant to bind a human who deliberately clicks 다시 시도 on a
 * rejected task: that click is a decision to spend more, exactly like the
 * fresh token headroom the retry route already grants. Without this, the
 * second retry of a rejected task found every artifact present, skipped every
 * stage, and returned to 봐주세요 in about two seconds — a button that answers
 * 200 and changes nothing.
 */
export function clearReworkArtifact(runId: string): boolean {
  // M59: the test gate's fix pass ('test-fix') is capped the same way, and a
  // deliberate 다시 시도 lifts that cap the same way.
  return (
    getDb().prepare("DELETE FROM artifacts WHERE run_id = ? AND type IN ('rework', 'test-fix')").run(runId)
      .changes > 0
  );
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
