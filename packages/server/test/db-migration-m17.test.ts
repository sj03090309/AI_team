import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M17 adds 'needs-review' to the tasks.status CHECK constraint, which SQLite
 * can only do by rebuilding the table. Two things have bitten this exact
 * migration shape before and both are asserted here: an explicit column list
 * (a migrated database has parent_task_id appended at the END, not where
 * schema.sql shows it, so SELECT * misaligns everything from run_id on) and
 * legacy_alter_table around the rename (otherwise SQLite rewrites other
 * tables' REFERENCES text to the temporary name — the M12 ledger corruption).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-m17-'));
const dbPath = join(dir, 'pre-m17.db');
process.env.DB_PATH = dbPath;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

// A database exactly as M16 left it: no 'needs-review', and parent_task_id
// tacked on the end by ALTER TABLE ADD COLUMN rather than declared inline.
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
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
    position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','running','paused','completed','failed','cancelled')),
    run_id TEXT REFERENCES runs(id),
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
`);
raw
  .prepare(
    `INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at)
     VALUES ('r1','build-fix','이전 작업','completed',200000,0,'2026-01-01','2026-01-01')`,
  )
  .run();
raw
  .prepare(
    `INSERT INTO tasks (id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, created_at, updated_at)
     VALUES ('t1','제목','내용','build-fix','/tmp/ws',3,7,'completed','r1','parent-1','2026-01-01','2026-01-02')`,
  )
  .run();
raw.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const db = getDb();

test('기존 DB에 needs-review가 추가되고 데이터는 그대로 보존된다', () => {
  const sql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'tasks'").get() as { sql: string }
  ).sql;
  assert.match(sql, /'needs-review'/);

  const row = db.prepare("SELECT * FROM tasks WHERE id = 't1'").get() as Record<string, unknown>;
  // 컬럼이 하나라도 밀리면 여기서 잡힌다 (SELECT * 로 복사했을 때의 증상).
  assert.equal(row.title, '제목');
  assert.equal(row.prompt, '내용');
  assert.equal(row.workspace_path, '/tmp/ws');
  assert.equal(row.priority, 3);
  assert.equal(row.position, 7);
  assert.equal(row.status, 'completed');
  assert.equal(row.run_id, 'r1');
  assert.equal(row.parent_task_id, 'parent-1');
  assert.equal(row.updated_at, '2026-01-02');
});

test('마이그레이션 후 needs-review로 실제 저장할 수 있다', () => {
  assert.doesNotThrow(() => {
    db.prepare("UPDATE tasks SET status = 'needs-review' WHERE id = 't1'").run();
  });
  const row = db.prepare("SELECT status FROM tasks WHERE id = 't1'").get() as { status: string };
  assert.equal(row.status, 'needs-review');
});

test('rename이 다른 테이블의 외래키 참조를 망가뜨리지 않았다', () => {
  const runsSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'runs'").get() as { sql: string }
  ).sql;
  assert.doesNotMatch(runsSql, /tasks_pre_m/i);
  // 새 task insert가 정상 동작하면 FK 텍스트가 살아있다는 뜻.
  assert.doesNotThrow(() => {
    db.prepare(
      `INSERT INTO tasks (id, title, prompt, preset, workspace_path, priority, position, status, run_id, parent_task_id, created_at, updated_at)
       VALUES ('t2',NULL,'새 작업','build-fix','/tmp/ws',0,8,'pending','r1',NULL,'2026-01-03','2026-01-03')`,
    ).run();
  });
});

test('정리', () => {
  closeDb();
});
