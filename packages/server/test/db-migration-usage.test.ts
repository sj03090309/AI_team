import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

/**
 * M59: an existing database gains the usage-reading columns on `quota_state`
 * and the 사용량 양보 settings table, keeping its sleep state, and reads as
 * "no reading yet" and "양보 꺼짐" until something says otherwise.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-mig-usage-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;

// quota_state exactly as every database before M59 has it, mid rate-limit sleep.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE quota_state (
    id TEXT PRIMARY KEY, window_tokens_used INTEGER NOT NULL DEFAULT 0, window_started_at TEXT,
    window_reset_at TEXT, sleeping INTEGER NOT NULL DEFAULT 0, sleep_until TEXT, last_rate_limit_at TEXT,
    active_task_id TEXT, active_run_id TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  );
  INSERT INTO quota_state VALUES ('singleton', 1234, NULL, '2099-01-01T00:00:00.000Z', 1, '2099-01-01T00:00:00.000Z', NULL, 't1', 'r1', 0, '2026-12-01');
`);
old.close();

const { getDb, closeDb } = await import('../src/db/index.js');
const { getQuotaState, getUsageReading, saveUsageReading, getWindowEndHoldUntil } = await import('../src/db/quota.js');
const { getUsageYieldSettings, saveUsageYieldSettings } = await import('../src/db/usage-yield.js');

test('기존 DB에 사용량 칸과 양보 설정 표가 생기고, 잠든 상태는 그대로다', () => {
  const cols = (getDb().prepare('PRAGMA table_info(quota_state)').all() as Array<{ name: string }>).map((c) => c.name);
  for (const name of ['usage_pct', 'usage_window', 'usage_resets_at', 'usage_seen_at', 'window_end_hold_until']) {
    assert.ok(cols.includes(name), name);
  }
  const q = getQuotaState('claude');
  assert.equal(q.sleeping, true);
  assert.equal(q.windowTokensUsed, 1234);
  assert.equal(getUsageReading(), null, '아직 받은 값이 없다');
  assert.equal(getWindowEndHoldUntil(), null);
  assert.equal(getUsageYieldSettings().enabled, false, '양보는 기본으로 꺼져 있다');
});

test('다시 열어도(두 번째 부팅) 같은 칸을 또 만들려 하지 않고, 값이 남는다', () => {
  saveUsageReading({ utilizationPct: 61, windowType: 'five_hour', resetsAt: '2099-01-01T00:00:00.000Z', seenAt: '2026-12-01T00:00:00.000Z' });
  saveUsageYieldSettings({ enabled: true, thresholdPct: 70, ranges: [{ days: [1], start: '09:00', end: '18:00' }] });
  closeDb();
  assert.doesNotThrow(() => getDb());
  assert.equal(getUsageReading()?.utilizationPct, 61);
  assert.equal(getUsageYieldSettings().thresholdPct, 70);
});

test('망가진 설정 줄은 꺼짐으로 읽는다', () => {
  getDb().prepare('UPDATE usage_yield_settings SET json = ? WHERE id = 1').run('{not json');
  assert.equal(getUsageYieldSettings().enabled, false);
});
