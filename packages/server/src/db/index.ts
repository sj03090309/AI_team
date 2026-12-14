import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { config } from '../config.js';
import { branchNameFor } from '../git/github.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let db: Database.Database | undefined;
/** Statements prepared once per connection (M60) — see prepareCached. */
const cachedStatements = new Map<string, Database.Statement>();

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
  // Runs first and independently of the checks below: a DB that already went
  // through the buggy pre-fix version of migrateRunsStatusAddCancelled needs
  // this regardless of what else it does or doesn't need — see
  // needsForeignKeyRepair's doc comment.
  if (needsForeignKeyRepair(database)) pending.push(repairShadowedForeignKeys);
  if (needsPausedMigration(database)) pending.push(migrateRunsStatusAddPaused);
  if (needsCurrentStageMigration(database)) pending.push(migrateRunsAddCurrentStage);
  if (needsParentTaskMigration(database)) pending.push(migrateTasksAddParentTaskId);
  if (needsPrColumnsMigration(database)) pending.push(migrateRunsAddPrColumns);
  if (needsRunsCancelledMigration(database)) pending.push(migrateRunsStatusAddCancelled);
  if (needsLastPauseReasonMigration(database)) pending.push(migrateRunsAddLastPauseReason);
  if (needsTasksCancelledMigration(database)) pending.push(migrateTasksStatusAddCancelled);
  if (needsTasksNeedsReviewMigration(database)) pending.push(migrateTasksStatusAddNeedsReview);
  if (needsPrMergedAtMigration(database)) pending.push(migrateRunsAddPrMergedAt);
  // Last on purpose: the tasks table rebuilds above copy an explicit
  // twelve-column list, so a column added before them would be dropped.
  if (needsTasksEngineMigration(database)) pending.push(migrateTasksAddEngine);
  if (needsTasksIsolationMigration(database)) pending.push(migrateTasksAddIsolation);
  // Same reason (and same position): plain ADD COLUMNs go after every rebuild.
  if (needsTasksPlanGateMigration(database)) pending.push(migrateTasksAddPlanGate);
  if (needsTaskJudgingMigration(database)) pending.push(migrateAddTaskJudging);
  if (needsQuotaUsageReadingMigration(database)) pending.push(migrateQuotaAddUsageReading);
  if (needsSteerNotesLiveMigration(database)) pending.push(migrateSteerNotesAddLive);
  if (needsResumeNotesSessionMigration(database)) pending.push(migrateResumeNotesAddSession);
  if (needsTestGateSubjectMigration(database)) pending.push(migrateTestGateAddSubject);
  // After migrateTasksAddIsolation: the backfill reads isolated/worktree_path.
  if (needsTasksLandingMigration(database)) pending.push(migrateTasksAddLanding);
  if (needsScoutLeftoverCleanup(database)) pending.push(dismissScoutLeftovers);
  if (pending.length === 0) return;

  // Only snapshot when a migration will actually run — not on every boot.
  if (existsSync(config.dbPath)) {
    const backupPath = `${config.dbPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    // checkpoint WAL first so the single file copy is the complete database
    database.pragma('wal_checkpoint(TRUNCATE)');
    copyFileSync(config.dbPath, backupPath);
    console.log(`[db] migration pending — backed up database to ${backupPath}`);
    pruneMigrationBackups();
  }

  for (const migrate of pending) migrate(database);
}

/**
 * M60: the idea scout is gone. The ideas it left unanswered would otherwise sit
 * in the suggestions panel for good with no group of their own, so they are
 * turned down the way "전부 안 할래요" would — dismissed, not deleted, so the
 * rows (and the backup taken just before) still hold them.
 */
function needsScoutLeftoverCleanup(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(backlog)').all() as Array<{ name: string }>;
  if (columns.length === 0) return false;
  return database.prepare("SELECT 1 FROM backlog WHERE source = 'scout' AND status = 'open' LIMIT 1").get() != null;
}

function dismissScoutLeftovers(database: Database.Database): void {
  database
    .prepare("UPDATE backlog SET status = 'dismissed', updated_at = ? WHERE source = 'scout' AND status = 'open'")
    .run(new Date().toISOString());
}

/** How many pre-migration copies (`<db>.bak-<time>`) to keep, newest first (M60). */
const MIGRATION_BACKUPS_KEPT = 3;
/** The time runMigrationsWithBackup puts after `.bak-`: an ISO time with `:` and `.` as `-`. */
const MIGRATION_BACKUP_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/**
 * Every pre-migration copy is the whole database, and nothing ever removed
 * one: a real install had nine of them beside the live file. The newest few are what
 * a failed migration would roll back to. Only names this file writes are
 * touched — a copy the owner made by hand (`.bak-before-…`) stays.
 */
function pruneMigrationBackups(): void {
  const dir = dirname(config.dbPath);
  const prefix = `${basename(config.dbPath)}.bak-`;
  const copies = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && MIGRATION_BACKUP_STAMP.test(f.slice(prefix.length)))
    .sort()
    .reverse(); // ISO times sort as text: newest first
  for (const f of copies.slice(MIGRATION_BACKUPS_KEPT)) {
    try {
      unlinkSync(join(dir, f));
    } catch {
      // An old copy we could not remove is harmless; never break boot over it.
    }
  }
}

function needsPausedMigration(database: Database.Database): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  return row != null && !row.sql.includes("'paused'");
}

/** M51: `tasks.engine` — which coding agent (claude | codex) runs the task. */
function migrateTasksAddEngine(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'engine')) return;
  database.exec("ALTER TABLE tasks ADD COLUMN engine TEXT NOT NULL DEFAULT 'claude'");
}

function needsTasksEngineMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'engine');
}

/**
 * M55: `tasks.isolated` (run in its own git worktree) and `tasks.worktree_path`
 * (where that worktree is, so a resume or retry goes back to the same one).
 * Every task already queued keeps the old one-folder-one-line behaviour.
 */
function migrateTasksAddIsolation(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'isolated')) {
    database.exec('ALTER TABLE tasks ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.some((c) => c.name === 'worktree_path')) {
    database.exec('ALTER TABLE tasks ADD COLUMN worktree_path TEXT');
  }
}

function needsTasksIsolationMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  return columns.length > 0 && !(columns.some((c) => c.name === 'isolated') && columns.some((c) => c.name === 'worktree_path'));
}

/**
 * M55-④: `tasks.plan_first` (stop after the plan), `tasks.hold_reason` (why a
 * paused task waits on the owner) and `tasks.plan_note` (the owner's note,
 * handed to the next stage once). Each column is checked on its own so a
 * half-applied earlier attempt cannot make the next boot fail.
 */
const TASKS_PLAN_GATE_COLUMNS: Array<[name: string, ddl: string]> = [
  ['plan_first', 'plan_first INTEGER NOT NULL DEFAULT 0'],
  ['hold_reason', 'hold_reason TEXT'],
  ['plan_note', 'plan_note TEXT'],
];

function migrateTasksAddPlanGate(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  const have = new Set(columns.map((c) => c.name));
  for (const [name, ddl] of TASKS_PLAN_GATE_COLUMNS) {
    if (!have.has(name)) database.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`);
  }
}

function needsTasksPlanGateMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (columns.length === 0) return false;
  const have = new Set(columns.map((c) => c.name));
  return TASKS_PLAN_GATE_COLUMNS.some(([name]) => !have.has(name));
}

/**
 * M59 작업 판정: `tasks.request` (the owner's own words of a follow-up, what
 * the size/model decision reads), `tasks.solo` (혼자 빠르게) and
 * `tasks.precheck` (what the submit-time check found the team cannot do, as
 * JSON). Each column is checked on its own, like the plan gate. (M60: the
 * `schedules` table this also used to extend is gone with 예약.)
 */
const TASK_JUDGING_COLUMNS: Array<[name: string, ddl: string]> = [
  ['request', 'request TEXT'],
  ['solo', 'solo INTEGER NOT NULL DEFAULT 0'],
  ['precheck', 'precheck TEXT'],
];

function missingTaskJudgingColumns(database: Database.Database): string[] {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  // A table that doesn't exist yet gets every column from schema.sql.
  if (columns.length === 0) return [];
  const have = new Set(columns.map((c) => c.name));
  return TASK_JUDGING_COLUMNS.filter(([name]) => !have.has(name)).map(([, ddl]) => ddl);
}

function migrateAddTaskJudging(database: Database.Database): void {
  for (const ddl of missingTaskJudgingColumns(database)) {
    database.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`);
  }
}

function needsTaskJudgingMigration(database: Database.Database): boolean {
  return missingTaskJudgingColumns(database).length > 0;
}

/**
 * M59: `steer_notes.consumed_live` — the note went straight into a Claude stage
 * that was already running, rather than waiting for the next stage. Every
 * older note was handed over at a stage start, so 0 is the truth for them.
 */
function migrateSteerNotesAddLive(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(steer_notes)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'consumed_live')) return;
  database.exec('ALTER TABLE steer_notes ADD COLUMN consumed_live INTEGER NOT NULL DEFAULT 0');
}

/**
 * M60: `stage_resume_notes.session_id` — the Claude session a stage was cut
 * off in, so the next attempt can continue that conversation. Older notes have
 * none, which just means "start fresh with the note", as before.
 */
function migrateResumeNotesAddSession(database: Database.Database): void {
  if (!needsResumeNotesSessionMigration(database)) return;
  database.exec('ALTER TABLE stage_resume_notes ADD COLUMN session_id TEXT');
}

function needsResumeNotesSessionMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(stage_resume_notes)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'session_id');
}

/**
 * M62: `test_gate_runs.subject` — the folder's type check is now recorded next
 * to its tests. Every older row is a test run, which is what the default says.
 */
function migrateTestGateAddSubject(database: Database.Database): void {
  if (!needsTestGateSubjectMigration(database)) return;
  database.exec("ALTER TABLE test_gate_runs ADD COLUMN subject TEXT NOT NULL DEFAULT 'test'");
}

function needsTestGateSubjectMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(test_gate_runs)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'subject');
}

function needsSteerNotesLiveMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(steer_notes)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'consumed_live');
}

/**
 * M59-E 내 폴더에 반영: `tasks.work_branch` (the branch an isolated task's
 * commits are on), `tasks.work_head` (that branch's commit when the task
 * finished) and `tasks.isolated_reason` (why it went there unasked). Each
 * column is checked on its own, like the plan gate.
 *
 * An isolated task from before this still has its worktree recorded and its
 * result on a branch named the way the scheduler always named it — written
 * down here so its result can be let into the folder like any new one.
 */
const TASKS_LANDING_COLUMNS: Array<[name: string, ddl: string]> = [
  ['work_branch', 'work_branch TEXT'],
  ['work_head', 'work_head TEXT'],
  ['isolated_reason', 'isolated_reason TEXT'],
];

function migrateTasksAddLanding(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  const have = new Set(columns.map((c) => c.name));
  for (const [name, ddl] of TASKS_LANDING_COLUMNS) {
    if (!have.has(name)) database.exec(`ALTER TABLE tasks ADD COLUMN ${ddl}`);
  }
  if (!have.has('work_branch') && have.has('isolated') && have.has('worktree_path')) {
    const rows = database
      .prepare('SELECT id, prompt FROM tasks WHERE isolated = 1 AND worktree_path IS NOT NULL AND work_branch IS NULL')
      .all() as Array<{ id: string; prompt: string }>;
    const set = database.prepare('UPDATE tasks SET work_branch = ? WHERE id = ?');
    for (const r of rows) set.run(branchNameFor(r.prompt.split('\n')[0].slice(0, 60), r.id), r.id);
  }
}

function needsTasksLandingMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (columns.length === 0) return false;
  const have = new Set(columns.map((c) => c.name));
  return TASKS_LANDING_COLUMNS.some(([name]) => !have.has(name));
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

/**
 * M34: 머지된 시각.
 *
 * 없어서 생긴 버그: 머지 라우트가 GitHub에는 반영해놓고 그 사실을 어디에도
 * 적지 않았다. pr_number는 그대로 남으니 새로고침하면 "이대로 반영하기"가
 * 다시 뜨고, 브리핑도 "올리면 끝"을 영원히 들고 있었다. 이미 한 일을 계속
 * 시키는 화면은 화면을 안 믿게 만든다.
 *
 * pr_number를 지우지 않고 별도 컬럼을 두는 이유는 PR 링크가 살아 있어야 하기
 * 때문이다 — 반영한 뒤에도 "그때 뭘 올렸더라"는 볼 수 있어야 한다.
 */
function migrateRunsAddPrMergedAt(database: Database.Database): void {
  const cols = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'pr_merged_at')) {
    database.exec('ALTER TABLE runs ADD COLUMN pr_merged_at TEXT');
  }
}

function needsPrMergedAtMigration(database: Database.Database): boolean {
  const cols = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  return cols.length > 0 && !cols.some((c) => c.name === 'pr_merged_at');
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
 *
 * legacy_alter_table = ON around the rename — see migrateRunsStatusAddCancelled's
 * doc comment below for why this specific pragma is not optional here.
 */
function migrateRunsStatusAddPaused(database: Database.Database): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'paused'")) return;

  database.pragma('foreign_keys = OFF');
  database.pragma('legacy_alter_table = ON');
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
  database.pragma('legacy_alter_table = OFF');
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

function needsRunsCancelledMigration(database: Database.Database): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  return row != null && !row.sql.includes("'cancelled'");
}

/**
 * M12: adds 'cancelled' to the `runs.status` CHECK constraint, for the new
 * cancel-a-running-task feature. Same rename-recreate-copy-drop dance as
 * migrateRunsStatusAddPaused.
 *
 * IMPORTANT #1 — explicit column list, not `INSERT ... SELECT *`: a real
 * database that lived through the incremental history (paused rebuild, then
 * current_stage/pr_* each bolted on via a separate ADD COLUMN) has those
 * columns positioned AFTER created_at/updated_at — append-only, since ALTER
 * TABLE ADD COLUMN always adds at the end — while a fresh schema.sql install
 * groups them before created_at/updated_at for readability. `SELECT *` is
 * positional, so those two orders silently mismatched and shifted every value
 * after created_at by one column, eventually landing NULL in a NOT NULL
 * column (caught by the crash-recovery test, which is the one path that
 * actually replays the full incremental chain instead of seeding a
 * hand-written "old schema"). Naming both sides explicitly makes the copy
 * correct regardless of physical column order.
 *
 * IMPORTANT #2 — `legacy_alter_table = ON`: found live, the hard way. SQLite
 * auto-rewrites OTHER tables' stored `REFERENCES runs(id)` clauses the moment
 * `runs` is renamed — `ledger.run_id REFERENCES runs(id)` silently became
 * `REFERENCES "runs_pre_m12"(id)`, and every insert into `ledger` (i.e. every
 * agent stage that recorded token usage) started throwing "no such table:
 * main.runs_pre_m12" the instant `DROP TABLE runs_pre_m12` ran — because the
 * intermediate name `ledger` now pointed at no longer existed. `foreign_keys
 * = OFF` only disables constraint ENFORCEMENT during the rename; it does
 * nothing to stop this text rewrite. `legacy_alter_table = ON` is the pragma
 * that actually disables the rewrite, so `ledger`/`artifacts` keep saying
 * `REFERENCES runs(id)` throughout — correct once `runs` exists under that
 * name again at the end of this function. Reproduced and verified in
 * isolation before landing this fix; see the M12 repair migration below for
 * fixing databases that already got corrupted by this exact bug.
 */
function migrateRunsStatusAddCancelled(database: Database.Database): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'cancelled'")) return;

  const cols =
    'id, preset, task, status, token_budget, cost_budget_usd, tokens_used, cost_used_usd, current_stage, pr_number, pr_url, pr_branch, created_at, updated_at';

  database.pragma('foreign_keys = OFF');
  database.pragma('legacy_alter_table = ON');
  database.exec(`
    BEGIN TRANSACTION;
    ALTER TABLE runs RENAME TO runs_pre_m12;
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      preset TEXT NOT NULL,
      task TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'halted', 'paused', 'cancelled')),
      token_budget INTEGER NOT NULL,
      cost_budget_usd REAL NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      cost_used_usd REAL NOT NULL DEFAULT 0,
      current_stage TEXT,
      pr_number INTEGER,
      pr_url TEXT,
      pr_branch TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO runs (${cols}) SELECT ${cols} FROM runs_pre_m12;
    DROP TABLE runs_pre_m12;
    COMMIT;
  `);
  database.pragma('legacy_alter_table = OFF');
  database.pragma('foreign_keys = ON');
}

/**
 * Repair for databases that already went through the buggy version of
 * migrateRunsStatusAddCancelled (or, in theory, the pre-existing
 * migrateRunsStatusAddPaused, which had the identical exposure and simply
 * hadn't been hit yet) — before `legacy_alter_table` was added above, both
 * left dependent tables pointing at a `runs_pre_mN` table that no longer
 * exists, so every INSERT into them has been failing outright since. This
 * doesn't touch `runs` itself; it only rewrites the dependents' stored FK
 * text back to `REFERENCES runs(id)`, preserving every row untouched.
 *
 * Scans EVERY table rather than a hardcoded list (M39). It used to name
 * `ledger` and `artifacts` explicitly, which was correct on the day it was
 * written and silently wrong afterwards: `backlog` gained a
 * `run_id REFERENCES runs(id)` in M10, so the next `runs` rename shadowed it
 * too and the repair walked straight past it. Found live — the idea scout was
 * failing with "no such table: main.runs_pre_m12" on every round and a queued
 * task crashed on it. A list of dependents is a thing that goes stale; asking
 * the schema is not.
 */
const SHADOWED_FK = /REFERENCES\s+"?runs_pre_m\d+"?/i;

function tablesWithShadowedFk(
  database: Database.Database,
): Array<{ name: string; sql: string }> {
  return (
    database
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL")
      .all() as Array<{ name: string; sql: string }>
  ).filter((r) => SHADOWED_FK.test(r.sql));
}

function needsForeignKeyRepair(database: Database.Database): boolean {
  return tablesWithShadowedFk(database).length > 0;
}

function repairShadowedForeignKeys(database: Database.Database): void {
  const rows = tablesWithShadowedFk(database);

  database.pragma('foreign_keys = OFF');
  database.pragma('legacy_alter_table = ON');
  for (const { name, sql } of rows) {
    const fixedSql = sql
      .replace(/REFERENCES\s+"?runs_pre_m\d+"?/gi, 'REFERENCES runs')
      .replace(new RegExp(`CREATE TABLE ${name}`, 'i'), `CREATE TABLE ${name}_repaired`);
    const cols = database
      .prepare(`PRAGMA table_info(${name})`)
      .all()
      .map((c: any) => c.name)
      .join(', ');
    database.exec(`
      BEGIN TRANSACTION;
      ${fixedSql};
      INSERT INTO ${name}_repaired (${cols}) SELECT ${cols} FROM ${name};
      DROP TABLE ${name};
      ALTER TABLE ${name}_repaired RENAME TO ${name};
      COMMIT;
    `);
    console.warn(`[db] repaired "${name}"'s foreign key reference (was pointing at a dropped rename-shadow table)`);
  }
  database.pragma('legacy_alter_table = OFF');
  database.pragma('foreign_keys = ON');
}

function needsLastPauseReasonMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  return columns.length > 0 && !columns.some((c) => c.name === 'last_pause_reason');
}

/** M12: `runs.last_pause_reason` — see shared/src/run.ts Run.lastPauseReason. */
function migrateRunsAddLastPauseReason(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === 'last_pause_reason')) return;
  database.exec('ALTER TABLE runs ADD COLUMN last_pause_reason TEXT');
}

function needsTasksCancelledMigration(database: Database.Database): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get() as { sql: string } | undefined;
  return row != null && !row.sql.includes("'cancelled'");
}

/**
 * M12: adds 'cancelled' to the `tasks.status` CHECK constraint. Same dance,
 * tasks side — and the same explicit-column-list requirement as
 * migrateRunsStatusAddCancelled above. `parent_task_id` was bolted on via
 * `ALTER TABLE ... ADD COLUMN` (migrateTasksAddParentTaskId), which appends
 * it after `updated_at` in a real migrated database, not in the position
 * schema.sql shows it — `SELECT *` would silently misalign every column
 * from `run_id` onward.
 *
 * `legacy_alter_table = ON` here too, on the same principle as the runs-side
 * migration above: nothing currently declares a `REFERENCES tasks(id)`
 * (checked — `backlog.task_id` is a plain column, no FK), so this rename
 * can't repeat that exact corruption today, but there's no upside to leaving
 * a future column addition to rediscover the same bug the hard way.
 */
function migrateTasksStatusAddCancelled(database: Database.Database): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'cancelled'")) return;

  const cols =
    'id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, created_at, updated_at';

  database.pragma('foreign_keys = OFF');
  database.pragma('legacy_alter_table = ON');
  database.exec(`
    BEGIN TRANSACTION;
    ALTER TABLE tasks RENAME TO tasks_pre_m12;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT,
      prompt TEXT NOT NULL,
      preset TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'failed', 'cancelled')),
      run_id TEXT REFERENCES runs(id),
      parent_task_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO tasks (${cols}) SELECT ${cols} FROM tasks_pre_m12;
    DROP TABLE tasks_pre_m12;
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    COMMIT;
  `);
  database.pragma('legacy_alter_table = OFF');
  database.pragma('foreign_keys = ON');
}

function needsTasksNeedsReviewMigration(database: Database.Database): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get() as { sql: string } | undefined;
  return row != null && !row.sql.includes("'needs-review'");
}

/**
 * M17: adds 'needs-review' to the `tasks.status` CHECK constraint.
 *
 * Same rebuild dance as migrateTasksStatusAddCancelled above, and the same two
 * non-negotiables: an explicit column list (a migrated database has
 * `parent_task_id` appended after `updated_at`, not where schema.sql shows it,
 * so `SELECT *` misaligns everything from `run_id` on) and
 * `legacy_alter_table = ON` around the rename (SQLite otherwise rewrites other
 * tables' `REFERENCES tasks(...)` text to point at the temporary name, which
 * is exactly how the ledger/artifacts corruption happened in M12).
 */
function migrateTasksStatusAddNeedsReview(database: Database.Database): void {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'needs-review'")) return;

  const cols =
    'id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, created_at, updated_at';

  database.pragma('foreign_keys = OFF');
  database.pragma('legacy_alter_table = ON');
  database.exec(`
    BEGIN TRANSACTION;
    ALTER TABLE tasks RENAME TO tasks_pre_m17;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT,
      prompt TEXT NOT NULL,
      preset TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
      run_id TEXT REFERENCES runs(id),
      parent_task_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO tasks (${cols}) SELECT ${cols} FROM tasks_pre_m17;
    DROP TABLE tasks_pre_m17;
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, priority DESC, position ASC);
    CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_path);
    CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
    COMMIT;
  `);
  database.pragma('legacy_alter_table = OFF');
  database.pragma('foreign_keys = ON');
}

/** M59: the plan-usage reading and window-end hold columns on `quota_state`. */
const QUOTA_USAGE_COLUMNS: ReadonlyArray<[string, string]> = [
  ['usage_pct', 'REAL'],
  ['usage_window', 'TEXT'],
  ['usage_resets_at', 'TEXT'],
  ['usage_seen_at', 'TEXT'],
  ['window_end_hold_until', 'TEXT'],
];

function needsQuotaUsageReadingMigration(database: Database.Database): boolean {
  const columns = database.prepare('PRAGMA table_info(quota_state)').all() as Array<{ name: string }>;
  const have = new Set(columns.map((c) => c.name));
  return columns.length > 0 && QUOTA_USAGE_COLUMNS.some(([name]) => !have.has(name));
}

/** M59: plain nullable ADD COLUMNs — idempotent, each added only when missing. */
function migrateQuotaAddUsageReading(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(quota_state)').all() as Array<{ name: string }>;
  const have = new Set(columns.map((c) => c.name));
  for (const [name, type] of QUOTA_USAGE_COLUMNS) {
    if (!have.has(name)) database.exec(`ALTER TABLE quota_state ADD COLUMN ${name} ${type}`);
  }
}

/**
 * A prepared statement kept for the life of the connection (M60). For the
 * queries the scheduler runs on every tick: preparing compiles the SQL each
 * time, and a tick used to do that for every one of them. Cleared with the
 * connection, so a reopened database never gets a statement from the old one.
 */
export function prepareCached(sql: string): Database.Statement {
  const database = getDb();
  let statement = cachedStatements.get(sql);
  if (!statement) {
    statement = database.prepare(sql);
    cachedStatements.set(sql, statement);
  }
  return statement;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = undefined;
  }
  cachedStatements.clear();
}
