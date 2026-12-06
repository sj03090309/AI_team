import type { SteerNote } from '@aiteam/shared';
import { getDb } from './index.js';

interface SteerRow {
  id: number;
  run_id: string;
  text: string;
  created_at: string;
  consumed_at: string | null;
  consumed_stage: string | null;
  consumed_live: number;
}

function rowToNote(row: SteerRow): SteerNote {
  return {
    id: row.id,
    runId: row.run_id,
    text: row.text,
    createdAt: row.created_at,
    consumedAt: row.consumed_at,
    consumedStage: row.consumed_stage,
    consumedLive: row.consumed_live === 1,
  };
}

/** Adds an owner note to a run. The caller has already checked the text and the run. */
export function insertSteerNote(runId: string, text: string): SteerNote {
  const createdAt = new Date().toISOString();
  const info = getDb()
    .prepare('INSERT INTO steer_notes (run_id, text, created_at) VALUES (?, ?, ?)')
    .run(runId, text, createdAt);
  return {
    id: Number(info.lastInsertRowid),
    runId,
    text,
    createdAt,
    consumedAt: null,
    consumedStage: null,
    consumedLive: false,
  };
}

/** One note by id, as it stands now. */
export function getSteerNote(id: number): SteerNote | undefined {
  const row = getDb().prepare('SELECT * FROM steer_notes WHERE id = ?').get(id) as SteerRow | undefined;
  return row ? rowToNote(row) : undefined;
}

/** All of a run's notes, oldest first. */
export function listSteerNotes(runId: string): SteerNote[] {
  const rows = getDb()
    .prepare('SELECT * FROM steer_notes WHERE run_id = ? ORDER BY id ASC')
    .all(runId) as SteerRow[];
  return rows.map(rowToNote);
}

/**
 * Hands the run's waiting notes to `stage`: marks every unconsumed one as taken
 * by it and returns them, oldest first. Select and update are one transaction,
 * so two callers can never both receive the same note. `live`: the stage is
 * already running and the notes go straight into its session (M59).
 */
export function consumeSteerNotes(runId: string, stage: string, opts: { live?: boolean } = {}): SteerNote[] {
  const db = getDb();
  const live = opts.live ? 1 : 0;
  return db.transaction((): SteerNote[] => {
    const rows = db
      .prepare('SELECT * FROM steer_notes WHERE run_id = ? AND consumed_at IS NULL ORDER BY id ASC')
      .all(runId) as SteerRow[];
    if (rows.length === 0) return [];
    const consumedAt = new Date().toISOString();
    const mark = db.prepare('UPDATE steer_notes SET consumed_at = ?, consumed_stage = ?, consumed_live = ? WHERE id = ?');
    for (const row of rows) mark.run(consumedAt, stage, live, row.id);
    return rows.map((row) => rowToNote({ ...row, consumed_at: consumedAt, consumed_stage: stage, consumed_live: live }));
  })();
}

/** Notes an earlier attempt of this same stage already received (a retry after a pause, or a rework pass). */
export function listNotesConsumedByStage(runId: string, stage: string): SteerNote[] {
  const rows = getDb()
    .prepare('SELECT * FROM steer_notes WHERE run_id = ? AND consumed_stage = ? ORDER BY id ASC')
    .all(runId, stage) as SteerRow[];
  return rows.map(rowToNote);
}
