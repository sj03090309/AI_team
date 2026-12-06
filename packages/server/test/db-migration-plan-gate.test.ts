import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M55-④/⑦: an existing database gains the plan-gate columns and the stage
 * tables without losing a row, and a task that predates them reads as an
 * ordinary task (no plan stop, no hold).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-plan-gate-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// The tasks table exactly as an M51 database has it: engine present, nothing newer.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
    run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_task_id TEXT,
    engine TEXT NOT NULL DEFAULT 'codex'
  );
  INSERT INTO tasks VALUES ('t1', '옛 작업', 'p', 'auto', '/w', 0, 0, 'paused', NULL, '2026-08-01', '2026-08-01', NULL, 'claude');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { getTask, findNextTask, insertTask } = await import('../src/db/tasks.js');

test('기존 DB에 계획 확인 칸이 생기고, 원래 있던 작업은 그대로다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  for (const name of ['plan_first', 'hold_reason', 'plan_note']) assert.ok(cols.includes(name), name);

  const t = getTask('t1');
  assert.equal(t?.title, '옛 작업', '행이 그대로 있어야 한다');
  assert.equal(t?.engine, 'claude');
  assert.equal(t?.planFirst, false);
  assert.equal(t?.holdReason, null);
  assert.equal(findNextTask()?.id, 't1', '옛 쉬는 작업은 평소처럼 다시 집힌다');
});

test('단계 기록 표가 만들어진다', () => {
  const tables = (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  assert.ok(tables.includes('stage_times'));
  assert.ok(tables.includes('run_commits'));
});

test('다시 열어도(두 번째 부팅) 마이그레이션이 같은 칸을 또 만들려 하지 않는다', () => {
  closeDb();
  assert.doesNotThrow(() => getDb());
  const t = insertTask({ id: 't2', prompt: 'x', preset: 'auto', workspacePath: '/w', planFirst: true });
  assert.equal(t.planFirst, true);
});
