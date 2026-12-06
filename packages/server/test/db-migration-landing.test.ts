import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M59-E: an existing database gains `tasks.work_branch`, `work_head` and
 * `isolated_reason` without losing a row; a separate-workspace task from before
 * gets its branch written down (named the way the scheduler always named it),
 * so its result can still be let into the folder; a second boot changes nothing.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-landing-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const old = new Database(dbPath);
old.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT, prompt TEXT NOT NULL, preset TEXT NOT NULL,
    workspace_path TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'paused', 'completed', 'needs-review', 'failed', 'cancelled')),
    run_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, parent_task_id TEXT,
    engine TEXT NOT NULL DEFAULT 'claude', isolated INTEGER NOT NULL DEFAULT 0, worktree_path TEXT,
    plan_first INTEGER NOT NULL DEFAULT 0, hold_reason TEXT, plan_note TEXT,
    request TEXT, solo INTEGER NOT NULL DEFAULT 0, precheck TEXT
  );
  INSERT INTO tasks (id, title, prompt, preset, workspace_path, position, status, created_at, updated_at, isolated, worktree_path)
    VALUES ('aaaaaaaa-1111', '옛 격리 작업', '로그인 화면 만들어줘
자세한 설명', 'auto', '/w', 0, 'completed', '2026-11-01', '2026-11-01', 1, '/x/.aiteam-worktrees/w-aaaaaaaa');
  INSERT INTO tasks (id, title, prompt, preset, workspace_path, position, status, created_at, updated_at)
    VALUES ('bbbbbbbb-2222', '옛 일반 작업', 'p', 'auto', '/w', 1, 'completed', '2026-11-01', '2026-11-01');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { getTask, getTaskWorkHead } = await import('../src/db/tasks.js');
const { branchNameFor } = await import('../src/git/github.js');

test('칸이 생기고, 예전 따로 작업 공간 작업은 가지 이름을 되찾는다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  for (const c of ['work_branch', 'work_head', 'isolated_reason']) assert.ok(cols.includes(c), c);

  const iso = getTask('aaaaaaaa-1111')!;
  assert.equal(iso.title, '옛 격리 작업');
  assert.equal(iso.workBranch, branchNameFor('로그인 화면 만들어줘', 'aaaaaaaa-1111'));
  assert.equal(iso.isolatedReason, null);
  assert.equal(getTaskWorkHead(iso.id), null, '끝난 커밋은 몰라도 된다 — 반영할 때 가지 끝을 쓴다');

  const plain = getTask('bbbbbbbb-2222')!;
  assert.equal(plain.workBranch, null);
});

test('두 번째로 열어도 다시 바꾸지 않는다 (멱등)', () => {
  closeDb();
  const cols = (getDb().prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.equal(cols.filter((c) => c === 'work_branch').length, 1);
  assert.ok(getTask('aaaaaaaa-1111')!.workBranch);
});
