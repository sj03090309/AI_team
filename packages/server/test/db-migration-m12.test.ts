import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// Own tmp dir + fresh module state, same pattern as db-migration.test.ts —
// getDb() reads config at import time so DB_PATH must be set first.
const dir = mkdtempSync(join(tmpdir(), 'aiteam-dbtest-m12-'));
const dbPath = join(dir, 'm11.db');
process.env.DB_PATH = dbPath;

/** M11-era schema: 'paused'/current_stage/PR columns exist, but no 'cancelled' or last_pause_reason. */
const OLD_RUNS_SQL = `CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  preset TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'halted', 'paused')),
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
)`;

const OLD_TASKS_SQL = `CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT,
  prompt TEXT NOT NULL,
  preset TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'failed')),
  run_id TEXT REFERENCES runs(id),
  parent_task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

test('M12: 기존 DB에 cancelled 상태와 last_pause_reason이 데이터 보존한 채 추가된다', async () => {
  const raw = new Database(dbPath);
  raw.exec(OLD_RUNS_SQL);
  raw.exec(OLD_TASKS_SQL);
  raw
    .prepare(
      "INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, tokens_used, cost_used_usd, current_stage, pr_number, pr_url, pr_branch, created_at, updated_at) VALUES ('r1', 'feature-dev', 'overnight task', 'paused', 200000, 0, 12345, 0.4, 'qa', 7, 'https://github.com/x/y/pull/7', 'aiteam/r1', '2026-07-20', '2026-07-20')",
    )
    .run();
  raw
    .prepare(
      "INSERT INTO tasks (id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, created_at, updated_at) VALUES ('t1', '중요한 일', '지난밤 작업', 'auto', '/tmp/proj', 0, 0, 'paused', 'r1', NULL, '2026-07-20', '2026-07-20')",
    )
    .run();
  raw.close();

  const { getDb, closeDb } = await import('../src/db/index.js');
  const db = getDb();

  // Old rows survived the rebuild intact.
  const run = db.prepare("SELECT * FROM runs WHERE id = 'r1'").get() as Record<string, unknown>;
  assert.equal(run.task, 'overnight task');
  assert.equal(run.tokens_used, 12345);
  assert.equal(run.pr_number, 7);
  assert.equal(run.last_pause_reason, null, '새 컬럼은 기존 행에서 NULL로 채워진다');

  const task = db.prepare("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
  assert.equal(task.title, '중요한 일');
  assert.equal(task.run_id, 'r1');

  // Both CHECK constraints now allow 'cancelled', and the new run column exists.
  const runsSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }
  ).sql;
  assert.ok(runsSql.includes("'cancelled'"), 'runs.status CHECK should allow cancelled');
  const runCols = db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  assert.ok(runCols.some((c) => c.name === 'last_pause_reason'));

  const tasksSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'tasks'").get() as { sql: string }
  ).sql;
  assert.ok(tasksSql.includes("'cancelled'"), 'tasks.status CHECK should allow cancelled');

  // The new status value is actually usable now, not just present in the SQL text.
  db.prepare("UPDATE runs SET status = 'cancelled' WHERE id = 'r1'").run();
  db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = 't1'").run();
  assert.equal((db.prepare("SELECT status FROM runs WHERE id = 'r1'").get() as { status: string }).status, 'cancelled');
  assert.equal((db.prepare("SELECT status FROM tasks WHERE id = 't1'").get() as { status: string }).status, 'cancelled');

  // The tasks table's index survived the rebuild too.
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'").all();
  assert.ok(idx.some((i: any) => i.name === 'idx_tasks_status'));

  closeDb();
});
