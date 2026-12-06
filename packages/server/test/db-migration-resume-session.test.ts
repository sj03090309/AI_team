import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M60: an existing database gains `stage_resume_notes.session_id`, keeping the
 * notes it has — which read as "no conversation to continue" (start fresh with
 * the note, as before).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-resume-session-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// stage_resume_notes exactly as M59 created it, with one pending note.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE stage_resume_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage TEXT NOT NULL, produces TEXT NOT NULL,
    base_sha TEXT NOT NULL, wip_sha TEXT, files_json TEXT NOT NULL, report_tail TEXT NOT NULL, reason TEXT NOT NULL,
    created_at TEXT NOT NULL, consumed_at TEXT
  );
  INSERT INTO stage_resume_notes (run_id, stage, produces, base_sha, wip_sha, files_json, report_tail, reason, created_at)
  VALUES ('r1', 'backend', 'diff', 'abc', NULL, '[]', '반쯤 했어요', 'rate-limit', '2026-12-06');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { insertStageResumeNote, listPendingResumeNotes } = await import('../src/db/run-stages.js');

test('기존 DB에 대화 id 칸이 생기고, 있던 메모는 "이어 열 대화 없음"으로 읽힌다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(stage_resume_notes)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes('session_id'));
  const [note] = listPendingResumeNotes('r1', 'backend', 'diff');
  assert.equal(note.reportTail, '반쯤 했어요');
  assert.equal(note.sessionId, null);
});

test('새 메모는 대화 id를 남기고, 다시 열어도(두 번째 부팅) 칸을 또 만들려 하지 않는다', () => {
  insertStageResumeNote('r1', {
    stage: 'backend',
    produces: 'diff',
    baseSha: 'abc',
    wipSha: null,
    files: [],
    reportTail: '',
    reason: 'connection',
    sessionId: 'sess-1',
  });
  closeDb();
  assert.doesNotThrow(() => getDb());
  assert.deepEqual(
    listPendingResumeNotes('r1', 'backend', 'diff').map((n) => n.sessionId),
    [null, 'sess-1'],
  );
});
