import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M60: every boot that migrates copies the whole database next to itself
 * (`<db>.bak-<time>`), and nothing ever removed one. Writing a new copy now
 * keeps the newest three — and never touches a copy the owner made by hand.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-backups-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// A database a migration still has to run on: steer_notes as M55 created it.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE steer_notes (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
    consumed_at TEXT, consumed_stage TEXT
  );
`);
old.close();

const earlier = [
  'db.sqlite.bak-2026-07-25T20-36-50-674Z',
  'db.sqlite.bak-2026-08-02T01-46-27-002Z',
  'db.sqlite.bak-2026-10-13T07-25-49-673Z',
  'db.sqlite.bak-2026-12-06T11-22-42-878Z',
];
for (const f of earlier) writeFileSync(join(dir, f), 'old copy');
writeFileSync(join(dir, 'db.sqlite.bak-before-lesson-clean'), 'mine');

const { getDb, closeDb } = await import('../src/db/index.js');

test('새 마이그레이션 백업을 쓰면 최근 3개만 남기고, 손으로 만든 백업은 그대로 둔다', () => {
  getDb();
  const left = readdirSync(dir).filter((f) => f.startsWith('db.sqlite.bak-')).sort();
  const stamped = left.filter((f) => /\d{4}-\d{2}-\d{2}T/.test(f));
  assert.equal(stamped.length, 3);
  assert.deepEqual(stamped.slice(0, 2), earlier.slice(2), '지운 건 가장 오래된 것들');
  assert.ok(left.includes('db.sqlite.bak-before-lesson-clean'), '손으로 만든 건 남는다');
  closeDb();
});
