import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M62: an existing database gains `test_gate_runs.subject` without losing a
 * test run; every older row reads as a test run, never as a type check.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-gate-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// test_gate_runs exactly as M59 created it.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE test_gate_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, kind TEXT NOT NULL, command TEXT NOT NULL,
    source TEXT, status TEXT NOT NULL, exit_code INTEGER, duration_ms INTEGER NOT NULL,
    output_tail TEXT NOT NULL, head_sha TEXT NOT NULL, created_at TEXT NOT NULL
  );
  INSERT INTO test_gate_runs VALUES (1, 'r1', 'baseline', 'npm test', 'package.json', 'passed', 0, 5, '', 'a', '2026-12-01T00:00:00Z');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { insertTestGateRun, listTestGateRuns } = await import('../src/db/test-gate.js');

test('기존 DB에 subject 칸이 생기고, 옛 기록은 테스트 기록으로 남는다', () => {
  assert.deepEqual(listTestGateRuns('r1').map((r) => [r.id, r.subject, r.command]), [[1, 'test', 'npm test']]);
  assert.deepEqual(listTestGateRuns('r1', 'typecheck'), []);
  insertTestGateRun('r1', {
    subject: 'typecheck',
    kind: 'baseline',
    command: 'npm run typecheck',
    source: 'package.json',
    status: 'passed',
    exitCode: 0,
    durationMs: 1,
    outputTail: '',
    headSha: 'a',
  });
  assert.deepEqual(listTestGateRuns('r1', 'typecheck').map((r) => r.command), ['npm run typecheck']);
  assert.equal(listTestGateRuns('r1', 'test').length, 1);
});

test('다시 열어도 같은 칸을 또 만들려 하지 않는다', () => {
  closeDb();
  assert.doesNotThrow(() => getDb());
  assert.equal(listTestGateRuns('r1').length, 2);
});
