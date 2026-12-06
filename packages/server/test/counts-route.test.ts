import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-counts-route-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { getDb } = await import('../src/db/index.js');
const { insertBacklogItem, updateBacklogStatus } = await import('../src/db/backlog.js');
const { addLessons } = await import('../src/owner/lessons.js');
const { saveRoleTrends } = await import('../src/owner/trends.js');
const app = Fastify();
registerHttpRoutes(app);
await app.ready();

async function counts() {
  const res = await app.inject({ method: 'GET', url: '/api/counts' });
  assert.equal(res.statusCode, 200);
  return res.json() as { backlog: number | null; lessons: number | null; study: number | null };
}

test('빈 상태에서는 세 숫자 모두 0이다', async () => {
  assert.deepEqual(await counts(), { backlog: 0, lessons: 0, study: 0 });
});

test('목록 페이지가 보여주는 것과 같은 수를 센다 — 열린 제안만, 교훈 수, 역할별 흐름 메모 합', async () => {
  const a = insertBacklogItem({ title: '로그인 오류 문구 다듬기', detail: '-', source: 'ceo', workspacePath: '/tmp/app' });
  insertBacklogItem({ title: '목록 정렬 고치기', detail: '-', source: 'ceo', workspacePath: '/tmp/app' });
  insertBacklogItem({ title: '버려진 제안', detail: '-', source: 'ceo', workspacePath: '/tmp/app' });
  const dismissed = insertBacklogItem({ title: '접은 제안', detail: '-', source: 'ceo', workspacePath: '/tmp/app' });
  assert.ok(a && dismissed);
  updateBacklogStatus(dismissed.id, 'dismissed');

  addLessons([
    { text: '훅 스크립트는 의존성 없이 단독 실행돼야 한다', source: 'techlead' },
    { text: '마이그레이션은 기존 데이터를 지우지 않게 짠다', source: 'backend' },
  ]);
  saveRoleTrends('frontend', [
    { text: '접근성 자동 검사', stance: 'adopt', reason: '나중 비용이 크다' },
    { text: '마이크로 프론트엔드', stance: 'avoid', reason: '1인 규모' },
  ]);
  saveRoleTrends('backend', [{ text: '작은 SQL 함수', stance: 'adapt', reason: '테스트하기 쉽다' }]);

  const got = await counts();
  assert.deepEqual(got, { backlog: 3, lessons: 2, study: 3 });

  // The same numbers the full lists give, so the nav and the page never disagree.
  const backlog = (await app.inject({ method: 'GET', url: '/api/backlog' })).json().backlog as unknown[];
  const lessons = (await app.inject({ method: 'GET', url: '/api/lessons' })).json().lessons as unknown[];
  const trends = (await app.inject({ method: 'GET', url: '/api/trends' })).json().trends as Array<{ notes: unknown[] }>;
  assert.equal(got.backlog, backlog.length);
  assert.equal(got.lessons, lessons.length);
  assert.equal(got.study, trends.reduce((n, r) => n + r.notes.length, 0));
});

test('한 목록을 못 읽어도 그 숫자만 비고 나머지는 나온다', async () => {
  // A lessons row that is not JSON reads as "no lessons" (getLessons is tolerant);
  // a broken backlog table is the case that throws, and only its number goes.
  getDb().exec('ALTER TABLE backlog RENAME TO backlog_moved');
  try {
    const got = await counts();
    assert.equal(got.backlog, null);
    assert.equal(got.lessons, 2);
    assert.equal(got.study, 3);
  } finally {
    getDb().exec('ALTER TABLE backlog_moved RENAME TO backlog');
  }
});
