import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M59: an existing database gains `steer_notes.consumed_live` and the
 * owner_questions table without losing a note; notes from before read as
 * handed over at a stage start (not live).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-m59-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// steer_notes exactly as M55 created it.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE steer_notes (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
    consumed_at TEXT, consumed_stage TEXT
  );
  INSERT INTO steer_notes VALUES (1, 'r1', '옛 메모', '2026-11-01T00:00:00Z', '2026-11-01T00:01:00Z', 'backend');
  INSERT INTO steer_notes VALUES (2, 'r1', '아직 안 쓴 메모', '2026-11-01T00:02:00Z', NULL, NULL);
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { listSteerNotes, consumeSteerNotes } = await import('../src/db/steer.js');

test('기존 DB에 바로 전달 칸이 생기고, 옛 메모는 그대로(바로 전달 아님)', () => {
  const cols = (getDb().prepare('PRAGMA table_info(steer_notes)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes('consumed_live'));
  const notes = listSteerNotes('r1');
  assert.deepEqual(notes.map((n) => [n.text, n.consumedStage, n.consumedLive]), [
    ['옛 메모', 'backend', false],
    ['아직 안 쓴 메모', null, false],
  ]);
  const [live] = consumeSteerNotes('r1', 'qa', { live: true });
  assert.equal(live.consumedLive, true);
});

test('질문 표가 만들어진다', () => {
  const tables = (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  assert.ok(tables.includes('owner_questions'));
});

test('다시 열어도 같은 칸을 또 만들려 하지 않는다', () => {
  closeDb();
  assert.doesNotThrow(() => getDb());
  assert.equal(listSteerNotes('r1').length, 2);
});
