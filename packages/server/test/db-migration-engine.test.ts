import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M51: an existing database gains `tasks.engine` without losing a row, and
 * every task already in it stays on Claude — the only engine there was.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-engine-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// The tasks table exactly as an M17+ database has it: parent_task_id
// appended last by its ALTER, every status the CHECK allows today, no engine.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
    run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_task_id TEXT
  );
  INSERT INTO tasks VALUES ('t1', '옛 작업', 'p', 'auto', '/w', 0, 0, 'completed', NULL, '2026-08-01', '2026-08-01', NULL);
`);
old.close();

const { getDb } = await import('../src/db/index.js');
const { getTask } = await import('../src/db/tasks.js');

test('기존 DB에 engine 칸이 생기고, 원래 있던 작업은 Claude로 남는다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes('engine'));
  const t = getTask('t1');
  assert.equal(t?.title, '옛 작업', '행이 그대로 있어야 한다');
  assert.equal(t?.engine, 'claude');
});
