import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M59: an existing database gains `tasks.request/solo/precheck` without
 * losing a row, and what was there before reads as an ordinary task — the
 * whole team, judged on its full prompt, nothing found. M60: 예약 is gone; an
 * old `schedules` table is left where it is, untouched.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-judging-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// tasks and schedules exactly as an M58 database has them.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
    run_id TEXT, parent_task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    engine TEXT NOT NULL DEFAULT 'codex', isolated INTEGER NOT NULL DEFAULT 0, worktree_path TEXT,
    plan_first INTEGER NOT NULL DEFAULT 0, hold_reason TEXT, plan_note TEXT
  );
  INSERT INTO tasks (id, title, prompt, preset, workspace_path, position, status, created_at, updated_at, engine)
    VALUES ('t1', '옛 작업', '로그인 고쳐줘', 'auto', '/w', 0, 'pending', '2026-11-01', '2026-11-01', 'claude');
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, workspace_path TEXT NOT NULL,
    preset TEXT NOT NULL DEFAULT 'auto', engine TEXT NOT NULL, plan_first INTEGER NOT NULL DEFAULT 0,
    isolated INTEGER NOT NULL DEFAULT 0, repeat TEXT NOT NULL CHECK (repeat IN ('once', 'daily', 'weekly')),
    time_of_day TEXT NOT NULL, weekday INTEGER, next_run_at TEXT, last_run_at TEXT, last_task_id TEXT,
    last_error TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO schedules (id, prompt, workspace_path, engine, repeat, time_of_day, created_at, updated_at)
    VALUES ('s1', '매일 테스트', '/w', 'claude', 'daily', '02:00', '2026-11-01', '2026-11-01');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { getTask, insertTask } = await import('../src/db/tasks.js');

const columns = (table: string) =>
  (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

test('기존 DB에 판정 칸이 생기고, 원래 있던 작업은 평소처럼 읽힌다 (옛 예약 표는 그대로)', () => {
  for (const name of ['request', 'solo', 'precheck']) assert.ok(columns('tasks').includes(name), name);
  assert.ok(!columns('schedules').includes('solo'), '없어진 기능의 표는 건드리지 않는다');
  assert.equal((getDb().prepare('SELECT count(*) AS n FROM schedules').get() as { n: number }).n, 1);

  const t = getTask('t1')!;
  assert.equal(t.title, '옛 작업');
  assert.equal(t.solo, false);
  assert.equal(t.request, null);
  assert.deepEqual(t.precheck, []);
});

test('점검 칸에 깨진 값이 있어도 작업은 열린다', () => {
  getDb().prepare("UPDATE tasks SET precheck = '{not json' WHERE id = 't1'").run();
  assert.deepEqual(getTask('t1')!.precheck, []);
});

test('다시 열어도(두 번째 부팅) 같은 칸을 또 만들려 하지 않는다', () => {
  closeDb();
  assert.doesNotThrow(() => getDb());
  const t = insertTask({
    id: 't2',
    prompt: 'x',
    preset: 'auto',
    workspacePath: '/w',
    solo: true,
    request: 'x',
    precheck: [{ code: 'push', message: 'm' }],
  });
  assert.equal(t.solo, true);
  assert.equal(t.request, 'x');
  assert.deepEqual(t.precheck, [{ code: 'push', message: 'm' }]);
});
