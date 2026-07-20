import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { config } from '../config.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let db: Database.Database | undefined;

/**
 * Opens (or returns the already-open) singleton better-sqlite3 connection and
 * applies schema.sql idempotently. Creates the containing directory for
 * DB_PATH if it doesn't exist yet.
 */
export function getDb(): Database.Database {
  if (db) return db;

  const dbDir = dirname(config.dbPath);
  if (dbDir && !existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true });
  }

  db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
  db.exec(schema);

  migrateRunsStatusAddPaused(db);
  migrateRunsAddCurrentStage(db);

  return db;
}

/**
 * One-time migration for M7: adds 'paused' to the `runs.status` CHECK
 * constraint. `CREATE TABLE IF NOT EXISTS` in schema.sql only affects fresh
 * databases — SQLite has no `ALTER TABLE ... ADD CONSTRAINT`, so an existing
 * `runs` table (e.g. from an M0–M6 install) needs the standard
 * rename-recreate-copy-drop dance instead. Idempotent: checks the table's
 * actual CREATE TABLE sql in sqlite_master before doing anything.
 */
function migrateRunsStatusAddPaused(database: Database.Database): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'paused'")) return;

  database.pragma('foreign_keys = OFF');
  database.exec(`
    BEGIN TRANSACTION;
    ALTER TABLE runs RENAME TO runs_pre_m7;
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      preset TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'halted', 'paused')),
      token_budget INTEGER NOT NULL,
      cost_budget_usd REAL NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      cost_used_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO runs SELECT * FROM runs_pre_m7;
    DROP TABLE runs_pre_m7;
    COMMIT;
  `);
  database.pragma('foreign_keys = ON');
}

/**
 * One-time migration for M8: adds the `current_stage` column to `runs`.
 * Unlike the status CHECK constraint, a plain nullable column can be added
 * with a normal `ALTER TABLE ... ADD COLUMN` — no rebuild needed. Idempotent
 * via PRAGMA table_info.
 */
function migrateRunsAddCurrentStage(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'current_stage')) return;
  database.exec('ALTER TABLE runs ADD COLUMN current_stage TEXT');
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined;
  }
}
