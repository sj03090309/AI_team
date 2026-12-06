import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-owner-profile-')), 'p.db');

const { getDb } = await import('../src/db/index.js');
getDb();
const { DEFAULT_PRINCIPLES, getOwnerPrinciples, saveOwnerPrinciples, renderPrinciplesForPrompt } =
  await import('../src/owner/profile.js');

function reset(): void {
  getDb().prepare("DELETE FROM memory WHERE scope = 'owner' AND key = 'principles'").run();
}

function storeRaw(value: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO memory (id, scope, key, value, created_at, updated_at)
       VALUES ('owner:principles', 'owner', 'principles', ?, ?, ?)`,
    )
    .run(value, now, now);
}

const mine = [{ title: '속도 우선', rule: '일단 돌아가게 만든다', evidence: '"빨리"' }];

test('저장된 게 없으면 기본 원칙을 쓴다', () => {
  reset();
  assert.equal(getOwnerPrinciples(), DEFAULT_PRINCIPLES);
});

test('저장하면 그대로 다시 읽힌다', () => {
  reset();
  saveOwnerPrinciples(mine);
  assert.deepEqual(getOwnerPrinciples(), mine);
});

test('다시 저장하면 덮어쓴다 — 행이 늘지 않는다', () => {
  reset();
  saveOwnerPrinciples(mine);
  const next = [...mine, { title: '둘째', rule: 'r', evidence: 'e' }];
  saveOwnerPrinciples(next);
  assert.deepEqual(getOwnerPrinciples(), next);
  const rows = getDb()
    .prepare("SELECT COUNT(*) AS n FROM memory WHERE scope = 'owner' AND key = 'principles'")
    .get() as { n: number };
  assert.equal(rows.n, 1);
});

test('깨진 JSON·빈 배열·배열 아닌 값이면 기본 원칙으로 돌아간다', () => {
  for (const bad of ['{not json', '[]', '{"title":"x"}', 'null']) {
    reset();
    storeRaw(bad);
    assert.equal(getOwnerPrinciples(), DEFAULT_PRINCIPLES, bad);
  }
});

test('프롬프트 블록: 제목 줄 뒤에 번호·굵은 제목·규칙·근거', () => {
  const text = renderPrinciplesForPrompt([
    { title: 'A', rule: 'ra', evidence: 'ea' },
    { title: 'B', rule: 'rb', evidence: 'eb' },
  ]);
  assert.equal(
    text,
    ['## 오너의 판단 원칙', '', '1. **A** — ra\n   (근거: ea)', '2. **B** — rb\n   (근거: eb)'].join('\n'),
  );
});

test('인자 없이 부르면 저장된 원칙을 그린다', () => {
  reset();
  saveOwnerPrinciples(mine);
  const text = renderPrinciplesForPrompt();
  assert.match(text, /1\. \*\*속도 우선\*\* — 일단 돌아가게 만든다/);
  assert.doesNotMatch(text, /비용이 1순위/);
  reset();
  assert.match(renderPrinciplesForPrompt(), /1\. \*\*비용이 1순위\*\*/);
});
