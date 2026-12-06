import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Background work (study) runs on Claude even though new tasks default
 * to Codex. Its spend must land in Claude's window — the one the scheduler
 * checks before starting it — not in the default (Codex) window.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-engine-window-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_TREND_TEXT = '1';

const { getQuotaState, updateQuotaState } = await import('../src/db/quota.js');
const { bookAssistantSpend, assistantBudgetState, assistantHasBudget } = await import('../src/assistant/index.js');
const { config } = await import('../src/config.js');
const { studyRole } = await import('../src/study/index.js');
const { studyUsageSummary } = await import('../src/db/study-usage.js');

test('정찰처럼 Claude에서 쓴 비서 몫은 Claude 한도에 잡히고, 비서 몫에도 더해진다', () => {
  const codexBefore = getQuotaState('codex').windowTokensUsed;
  const claudeBefore = getQuotaState('claude').windowTokensUsed;
  const spentBefore = assistantBudgetState('claude').spent;

  bookAssistantSpend(100, 'claude');

  assert.equal(getQuotaState('claude').windowTokensUsed, claudeBefore + 100);
  assert.equal(getQuotaState('codex').windowTokensUsed, codexBefore);
  assert.equal(assistantBudgetState('claude').spent, spentBefore + 100);
});

test('엔진을 안 주면 기본 엔진(Claude) 한도에 잡힌다', () => {
  const claudeBefore = getQuotaState('claude').windowTokensUsed;
  bookAssistantSpend(50);
  assert.equal(getQuotaState('claude').windowTokensUsed, claudeBefore + 50);
});

test('공부는 Claude 한도에서 쓴다 (스케줄러가 Claude 한도를 보고 시작시키므로)', async () => {
  const codexBefore = getQuotaState('codex').windowTokensUsed;
  const claudeBefore = getQuotaState('claude').windowTokensUsed;

  await studyRole('pm');

  assert.ok(getQuotaState('claude').windowTokensUsed > claudeBefore);
  assert.equal(getQuotaState('codex').windowTokensUsed, codexBefore);
});

test('공부에 쓴 양은 세션마다 따로 남는다 — 창이 넘어가도 나중에 볼 수 있게 (M60)', async () => {
  const before = studyUsageSummary();
  const windowBefore = getQuotaState('claude').windowTokensUsed;
  await studyRole('qa');
  const after = studyUsageSummary();
  assert.equal(after.sessions, before.sessions + 1);
  assert.equal(after.tokens - before.tokens, getQuotaState('claude').windowTokensUsed - windowBefore, '창에 더한 만큼 그대로');
});

test('Codex를 아무도 안 써도, Claude 창이 새로 열리면 정찰 몫이 다시 찬다', () => {
  // Codex 창은 한 번도 시작되지 않은 채(0) 정찰만 Claude에서 몫을 다 쓴다.
  updateQuotaState({ windowTokensUsed: 0, windowStartedAt: null }, 'codex');
  bookAssistantSpend(config.assistantWindowTokenBudget, 'claude');
  assert.equal(assistantHasBudget(getQuotaState('claude').windowTokensUsed, 'claude'), false);
  // 비서(기본 엔진) 몫은 정찰 때문에 잠기지 않는다.
  assert.equal(assistantHasBudget(getQuotaState('codex').windowTokensUsed, 'codex'), true);

  // Claude 창이 넘어가면(사용량 0으로 리셋) 정찰 몫도 돌아온다.
  updateQuotaState({ windowTokensUsed: 0 }, 'claude');
  assert.equal(assistantHasBudget(getQuotaState('claude').windowTokensUsed, 'claude'), true);
});
