import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Regression test for a real bug hit live: migrateRunsStatusAddCancelled's
 * `ALTER TABLE runs RENAME TO runs_pre_m12` silently rewrote `ledger` and
 * `artifacts`'s stored `REFERENCES runs(id)` to `REFERENCES "runs_pre_m12"(id)`
 * — a SQLite behavior `foreign_keys = OFF` does NOT suppress — so every
 * ledger/artifact insert (i.e. every agent stage that recorded token usage)
 * started throwing "no such table: main.runs_pre_m12" the moment the
 * intermediate table was dropped. Fixed with `legacy_alter_table = ON` around
 * the rename. See db-migration-fk-repair-existing.test.ts for the repair path
 * covering databases that already got corrupted by the pre-fix version.
 *
 * Own file (own module-level DB_PATH before the one dynamic import), matching
 * db-migration.test.ts / db-migration-m12.test.ts: getDb() is a module-level
 * singleton, so two scenarios can't share one import inside a single file —
 * the second call would just return the first scenario's already-open
 * connection instead of opening its own dbPath.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-fktest-fwd-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// Seed an M11-era DB: runs without 'cancelled', plus ledger/artifacts that
// reference it — the exact shape that triggers the SQLite rewrite.
const raw = new Database(dbPath);
raw.exec(`
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, preset TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','halted','paused')),
    token_budget INTEGER NOT NULL, cost_budget_usd REAL NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0, cost_used_usd REAL NOT NULL DEFAULT 0,
    current_stage TEXT, pr_number INTEGER, pr_url TEXT, pr_branch TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE ledger (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), artifact_id TEXT,
    agent TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), type TEXT NOT NULL,
    produced_by TEXT NOT NULL, parent_ids TEXT NOT NULL DEFAULT '[]',
    payload TEXT NOT NULL, created_at TEXT NOT NULL
  );
`);
raw
  .prepare(
    "INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at) VALUES ('r1','feature-dev','t','completed',200000,0,'2026-01-01','2026-01-01')",
  )
  .run();
raw.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const db = getDb();

test('cancelled 마이그레이션 이후에도 ledger/artifacts insert가 정상 동작한다', () => {
  // This is the exact call that broke live: recordUsage() -> insertLedgerEntry().
  assert.doesNotThrow(() => {
    db.prepare(
      `INSERT INTO ledger (id, run_id, agent, model, input_tokens, output_tokens, cost_usd, created_at)
       VALUES ('l1', 'r1', 'backend', 'claude-sonnet-4-6', 10, 20, 0.01, '2026-01-02')`,
    ).run();
  }, 'ledger insert must survive the cancelled-status migration');

  assert.doesNotThrow(() => {
    db.prepare(
      `INSERT INTO artifacts (id, run_id, type, produced_by, payload, created_at)
       VALUES ('a1', 'r1', 'diff', 'backend', '{}', '2026-01-02')`,
    ).run();
  }, 'artifacts insert must survive the cancelled-status migration');

  const ledgerSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ledger'").get() as { sql: string }
  ).sql;
  assert.match(ledgerSql, /REFERENCES\s+runs\(/i);
  assert.doesNotMatch(ledgerSql, /runs_pre_m/i);
});

test('정리', () => {
  closeDb();
});
