import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// getDb() reads config at import time, so DB_PATH must be set before the
// dynamic import below.
const dir = mkdtempSync(join(tmpdir(), 'aiteam-quota-'));
process.env.DB_PATH = join(dir, 'quota.db');

const { getQuotaState, updateQuotaState, incrementWindowTokens, rolloverWindowIfElapsed } =
  await import('../src/db/quota.js');
const { closeDb } = await import('../src/db/index.js');

const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();

test('리셋 시각이 지나면 사용량이 0으로 초기화된다', () => {
  // A window that was spent and whose reset time has already passed — the
  // real-world state that used to persist forever (4.7M tokens over 4 days).
  updateQuotaState({
    windowTokensUsed: 4_730_280,
    windowStartedAt: iso(-4 * 24 * 60 * 60_000),
    windowResetAt: iso(-60_000),
  });

  const rolled = rolloverWindowIfElapsed();

  assert.equal(rolled.windowTokensUsed, 0, '지난 창의 사용량은 새 창으로 넘어오지 않는다');
  assert.equal(rolled.windowStartedAt, null);
  assert.equal(
    rolled.windowResetAt,
    null,
    '다음 리셋 시각은 rate limit 응답에서만 알 수 있으므로 비워둔다',
  );
  // Persisted, not just returned.
  assert.equal(getQuotaState().windowTokensUsed, 0);
});

test('리셋 시각이 아직 남아 있으면 사용량을 건드리지 않는다', () => {
  updateQuotaState({
    windowTokensUsed: 12_000,
    windowStartedAt: iso(-60_000),
    windowResetAt: iso(60 * 60_000),
  });

  const same = rolloverWindowIfElapsed();

  assert.equal(same.windowTokensUsed, 12_000);
  assert.ok(same.windowResetAt, '창이 살아 있으면 리셋 시각도 유지된다');
});

test('리셋 시각을 모르면(null) 사용량은 계속 누적된다', () => {
  // No rate limit has ever been hit, so there is no window boundary to cross.
  updateQuotaState({ windowTokensUsed: 500, windowStartedAt: iso(-1_000), windowResetAt: null });

  assert.equal(rolloverWindowIfElapsed().windowTokensUsed, 500);
});

test('리셋 시각을 몰라도, 시작한 지 5시간이 지난 창은 끝난 것으로 본다', () => {
  // The real database: a window started on 8월 8일, never rate-limited, still
  // "이번 시간에 쓴 양 9,009,500" in October — every study and scout since had
  // been piled onto it.
  updateQuotaState({
    windowTokensUsed: 9_009_500,
    windowStartedAt: iso(-65 * 24 * 60 * 60_000),
    windowResetAt: null,
  });

  const rolled = rolloverWindowIfElapsed();
  assert.equal(rolled.windowTokensUsed, 0);
  assert.equal(rolled.windowStartedAt, null);
});

test('시작한 지 5시간이 안 된 창은 리셋 시각을 몰라도 그대로 둔다', () => {
  updateQuotaState({
    windowTokensUsed: 70_000,
    windowStartedAt: iso(-(5 * 60 - 1) * 60_000),
    windowResetAt: null,
  });

  assert.equal(rolloverWindowIfElapsed().windowTokensUsed, 70_000);
});

test('알려준 리셋 시각이 아직 남았으면 시작한 지 오래됐어도 그 시각을 따른다', () => {
  updateQuotaState({
    windowTokensUsed: 40_000,
    windowStartedAt: iso(-6 * 60 * 60_000),
    windowResetAt: iso(30 * 60_000),
  });

  assert.equal(rolloverWindowIfElapsed().windowTokensUsed, 40_000);
});

test('리셋 직후의 사용량은 새 창에 기록된다', () => {
  updateQuotaState({
    windowTokensUsed: 999_999,
    windowStartedAt: iso(-2 * 60 * 60_000),
    windowResetAt: iso(-1_000),
  });

  // The next recorded spend must not be added on top of the expired window.
  const after = incrementWindowTokens(1_500);

  assert.equal(after.windowTokensUsed, 1_500);
  assert.ok(after.windowStartedAt, '새 창의 시작 시각이 기록된다');
  assert.ok(
    new Date(after.windowStartedAt!).getTime() > Date.now() - 5_000,
    '시작 시각은 지난 창이 아니라 지금이어야 한다',
  );

  closeDb();
});
