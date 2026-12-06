import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M55 ①: an existing database gains `tasks.isolated` and `tasks.worktree_path`
 * without losing a row, every task already in it stays an ordinary one, and a
 * second boot does nothing more.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-isolated-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// The tasks table as an M51 database has it: engine present, nothing from M55.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
    run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_task_id TEXT,
    engine TEXT NOT NULL DEFAULT 'claude'
  );
  INSERT INTO tasks VALUES ('t1', '옛 작업', 'p', 'auto', '/w', 0, 0, 'completed', NULL, '2026-08-01', '2026-08-01', NULL, 'codex');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { getTask, getTaskWorktreePath, insertTask } = await import('../src/db/tasks.js');

test('기존 DB에 isolated·worktree_path 칸이 생기고, 원래 있던 작업은 일반 작업으로 남는다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes('isolated'));
  assert.ok(cols.includes('worktree_path'));

  const t = getTask('t1');
  assert.equal(t?.title, '옛 작업', '행이 그대로 있어야 한다');
  assert.equal(t?.engine, 'codex');
  assert.equal(t?.isolated, false);
  assert.equal(getTaskWorktreePath('t1'), null);

  assert.equal(insertTask({ id: 't2', prompt: 'q', preset: 'auto', workspacePath: '/w', isolated: true }).isolated, true);
});

test('두 번째로 열어도 다시 바꾸지 않는다 (멱등)', () => {
  closeDb();
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.equal(cols.filter((c) => c === 'isolated').length, 1);
  assert.equal(getTask('t2')?.isolated, true, '이미 들어간 값도 그대로');
});
