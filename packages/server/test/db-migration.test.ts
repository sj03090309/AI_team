import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// getDb() reads config at import time, so DB_PATH must be set before the
// dynamic import below. Each test gets its own tmp dir + fresh module state.
const dir = mkdtempSync(join(tmpdir(), 'aiteam-dbtest-'));
const dbPath = join(dir, 'crash.db');
process.env.DB_PATH = dbPath;

/** Old (pre-M7) runs schema: no 'paused' in the CHECK, no current_stage. */
const OLD_RUNS_SQL = `CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  preset TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'halted')),
  token_budget INTEGER NOT NULL,
  cost_budget_usd REAL NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  cost_used_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

test('마이그레이션 도중 크래시한 DB를 부팅 시 복구한다', async () => {
  // Reproduce the exact crash state that corrupted the dev DB once: the
  // rebuild renamed runs -> runs_pre_m7 and died before finishing, leaving a
  // half-built empty `runs` behind.
  const raw = new Database(dbPath);
  raw.exec(OLD_RUNS_SQL);
  raw
    .prepare(
      "INSERT INTO runs VALUES ('r1', 'feature-dev', 'important overnight task', 'halted', 1000, 0, 42, 0, '2026-07-22', '2026-07-22')",
    )
    .run();
  raw.exec('ALTER TABLE runs RENAME TO runs_pre_m7');
  raw.exec("CREATE TABLE runs (id TEXT PRIMARY KEY)"); // half-built replacement
  raw.close();

  const { getDb, closeDb } = await import('../src/db/index.js');
  const db = getDb();

  // The queued work survived...
  const row = db.prepare("SELECT task, tokens_used FROM runs WHERE id = 'r1'").get() as {
    task: string;
    tokens_used: number;
  };
  assert.equal(row.task, 'important overnight task');
  assert.equal(row.tokens_used, 42);

  // ...the remnant is gone, the schema is current...
  const leftover = db
    .prepare("SELECT name FROM sqlite_master WHERE name = 'runs_pre_m7'")
    .get();
  assert.equal(leftover, undefined);
  const sql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }
  ).sql;
  assert.ok(sql.includes("'paused'"), 'paused should be in the CHECK constraint');
  const cols = db.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
  assert.ok(cols.some((c) => c.name === 'current_stage'));

  // ...and a file backup was taken before the schema was touched.
  const backups = readdirSync(dir).filter((f) => f.includes('.bak-'));
  assert.ok(backups.length >= 1, 'a .bak file should exist');

  closeDb();
});
