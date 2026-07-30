import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * Covers the repair path (needsForeignKeyRepair / repairLedgerArtifactsForeignKeys
 * in db/index.ts) for a database that already got corrupted by the pre-fix
 * version of migrateRunsStatusAddCancelled — see
 * db-migration-fk-repair-forward.test.ts for the bug itself and the forward
 * fix. Own file for the same module-singleton reason documented there.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-fktest-existing-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// Reproduce the corrupted state directly, matching what the buggy migration
// actually left behind on the live database (verified by hand before this
// fix): `runs` is fine and current, but `ledger`/`artifacts` still say
// `runs_pre_m12`.
const raw = new Database(dbPath);
raw.exec(`
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, preset TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','halted','paused','cancelled')),
    token_budget INTEGER NOT NULL, cost_budget_usd REAL NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0, cost_used_usd REAL NOT NULL DEFAULT 0,
    current_stage TEXT, pr_number INTEGER, pr_url TEXT, pr_branch TEXT,
    last_pause_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE ledger (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES "runs_pre_m12"(id), artifact_id TEXT,
    agent TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES "runs_pre_m12"(id), type TEXT NOT NULL,
    produced_by TEXT NOT NULL, parent_ids TEXT NOT NULL DEFAULT '[]',
    payload TEXT NOT NULL, created_at TEXT NOT NULL
  );
`);
raw
  .prepare(
    "INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at) VALUES ('r1','feature-dev','t','completed',200000,0,'2026-01-01','2026-01-01')",
  )
  .run();
// A row that predates the corruption — must survive the repair untouched.
// better-sqlite3 defaults `foreign_keys` to ON, and this raw connection
// (unlike getDb()'s, which explicitly manages the pragma) would otherwise
// refuse the insert here for the same reason the real bug threw at runtime —
// this table's FK clause already points at nothing. Off just long enough to
// seed the row; the point of this test is the repair step that follows, not
// re-proving the original crash.
raw.pragma('foreign_keys = OFF');
raw
  .prepare(
    "INSERT INTO ledger (id, run_id, agent, model, input_tokens, output_tokens, cost_usd, created_at) VALUES ('l0','r1','pm','claude-sonnet-4-6',5,5,0.001,'2026-01-01')",
  )
  .run();
raw.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const db = getDb();

test('이미 오염된 DB(런타임에 실제로 관측된 상태)를 부팅 시 복구한다', () => {
  const ledgerSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ledger'").get() as { sql: string }
  ).sql;
  assert.doesNotMatch(ledgerSql, /runs_pre_m/i, '복구 후에는 더 이상 존재하지 않는 테이블을 가리키면 안 된다');
  assert.match(ledgerSql, /REFERENCES\s+runs\(/i);

  const preserved = db.prepare("SELECT * FROM ledger WHERE id = 'l0'").get() as
    | { agent: string }
    | undefined;
  assert.ok(preserved, '복구 이전 데이터가 사라지면 안 된다');
  assert.equal(preserved.agent, 'pm', '복구 이전 데이터의 내용도 그대로 보존돼야 한다');

  assert.doesNotThrow(() => {
    db.prepare(
      `INSERT INTO ledger (id, run_id, agent, model, input_tokens, output_tokens, cost_usd, created_at)
       VALUES ('l1', 'r1', 'backend', 'claude-sonnet-4-6', 10, 20, 0.01, '2026-01-02')`,
    ).run();
  }, '복구 후에는 새 insert도 정상 동작해야 한다');
});

test('정리', () => {
  closeDb();
});
