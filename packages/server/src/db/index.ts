import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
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

  recoverInterruptedMigration(db);

  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf-8');
  db.exec(schema);

  runMigrationsWithBackup(db);

  return db;
}

/**
 * A crash mid-table-rebuild once left this database with `runs` renamed away
 * and nothing usable in its place ("no such table: main.runs_pre_m7" on the
 * next boot) — survivable on a dev DB, catastrophic on a queue that has been
 * collecting overnight work. Two defenses, both here:
 *
 * 1. recoverInterruptedMigration: if a `*_pre_m7`-style backup table is still
 *    present at boot, the previous rebuild never committed — put the original
 *    back before anything else touches the schema.
 * 2. runMigrationsWithBackup: before any migration that will actually modify
 *    the schema, snapshot the whole DB file next to itself. Worst case the
 *    operator renames the `.bak` back and loses nothing.
 */
function recoverInterruptedMigration(database: Database.Database): void {
  const leftover = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%_pre_m%'")
    .all() as Array<{ name: string }>;

  for (const { name } of leftover) {
    const original = name.replace(/_pre_m\d+$/, '');
    const originalExists = database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(original);
    console.warn(`[db] found interrupted migration remnant "${name}" — restoring "${original}"`);
    database.pragma('foreign_keys = OFF');
    if (originalExists) {
      // The half-built replacement is the suspect copy; the renamed original
      // is the source of truth. Drop the replacement, restore the original.
      database.exec(`DROP TABLE "${original}"`);
    }
    database.exec(`ALTER TABLE "${name}" RENAME TO "${original}"`);
    database.pragma('foreign_keys = ON');
  }
}

function runMigrationsWithBackup(database: Database.Database): void {
  const pending: Array<(d: Database.Database) => void> = [];
  if (needsPausedMigration(database)) pending.push(migrateRunsStatusAddPaused);
  if (needsCurrentStageMigration(database)) pending.push(migrateRunsAddCurrentStage);
  if (needsParentTaskMigration(database)) pending.push(migrateTasksAddParentTaskId);
  if (needsPrColumnsMigration(database)) pending.push(migrateRunsAddPrColumns);
  if (pending.length === 0) return;

  // Only snapshot when a migration will actually run — not on every boot.
  if (existsSync(config.dbPath)) {
    const backupPath = `${config.dbPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    // checkpoint WAL first so the single file copy is the complete database
    database.pragma('wal_checkpoint(TRUNCATE)');
    copyFileSync(config.dbPath, backupPath);
    console.log(`[db] migration pending — backed up database to ${backupPath}`);
  }

  for (const migrate of pending) migrate(database);
}

function needsPausedMigration(database: Database.Database): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  return row != null && !row.sql.includes("'paused'");
}

/** M10: `tasks.parent_task_id` links a follow-up task to the task it continues. */
function migrateTasksAddParentTaskId(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'parent_task_id')) return;
  database.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT');
}

function needsParentTaskMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'parent_task_id');
}

/** M11: PR 정보 컬럼 (브랜치 push + PR 자동 생성 결과). */
function migrateRunsAddPrColumns(database: Database.Database): void {
  const cols = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  const have = new Set(cols.map((c) => c.name));
  for (const [name, type] of [['pr_number', 'INTEGER'], ['pr_url', 'TEXT'], ['pr_branch', 'TEXT']]) {
    if (!have.has(name)) database.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
  }
}

function needsPrColumnsMigration(database: Database.Database): boolean {
  const cols = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  return cols.length > 0 && !cols.some((c) => c.name === 'pr_url');
}

function needsCurrentStageMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'current_stage');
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
