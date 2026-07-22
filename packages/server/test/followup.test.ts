import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-fu-')), 'fu.db');

const { getDb, closeDb } = await import('../src/db/index.js');
const { insertArtifact } = await import('../src/db/artifacts.js');
const { buildFollowUpPrompt } = await import('../src/orchestrator/followup.js');

const RUN_ID = 'run-1';
const now = new Date().toISOString();

getDb()
  .prepare(
    `INSERT INTO runs (id, preset, task, status, token_budget, cost_budget_usd, created_at, updated_at)
     VALUES (?, 'auto', '캘린더 만들기', 'completed', 1000, 0, ?, ?)`,
  )
  .run(RUN_ID, now, now);

insertArtifact({
  id: 'a1',
  runId: RUN_ID,
  type: 'diff',
  producedBy: 'backend',
  parentIds: [],
  payload: {
    summary: '백엔드 완료',
    baseSha: 'a',
    commitSha: 'b',
    filesChanged: ['server/api.js', 'server/db.js'],
    patch: '',
  },
});
insertArtifact({
  id: 'a2',
  runId: RUN_ID,
  type: 'ui-diff',
  producedBy: 'frontend',
  parentIds: [],
  payload: {
    summary: 'UI 완료',
    baseSha: 'b',
    commitSha: 'c',
    filesChanged: ['web/Calendar.jsx'],
    patch: '',
  },
});
insertArtifact({
  id: 'a3',
  runId: RUN_ID,
  type: 'review',
  producedBy: 'techlead',
  parentIds: [],
  payload: { summary: '승인 — 다만 월 경계 처리에 엣지 케이스가 남아 있음.' },
});

const parent = {
  id: 't1',
  title: '캘린더',
  prompt: '캘린더 웹사이트를 만들어줘. 일정 추가/삭제하고 월별로 볼 수 있게.',
  preset: 'auto',
  workspacePath: '/tmp/ws',
  priority: 0,
  position: 0,
  status: 'completed' as const,
  runId: RUN_ID,
  parentTaskId: null,
  createdAt: now,
  updatedAt: now,
};

test('후속 작업 프롬프트에 이전 맥락이 모두 담긴다', () => {
  const out = buildFollowUpPrompt(parent, '알림 기능도 추가해줘');

  assert.match(out, /이어서 하는 작업/);
  assert.match(out, /처음부터 새로 만들지 말고/);
  // 이전 요청
  assert.match(out, /캘린더 웹사이트를 만들어줘/);
  // 백엔드와 프론트엔드가 만든 파일이 모두 (타입이 달라도) 포함
  assert.match(out, /server\/api\.js/);
  assert.match(out, /web\/Calendar\.jsx/);
  // 마지막 검토 의견 — 이미 알려진 미흡한 점이 넘어가야 함
  assert.match(out, /월 경계 처리에 엣지 케이스/);
  // 새 요청
  assert.match(out, /알림 기능도 추가해줘/);
});

test('빈 줄이 중복되지 않는다', () => {
  const out = buildFollowUpPrompt(parent, '알림 추가');
  assert.ok(!/\n{3,}/.test(out), `연속 빈 줄 발견:\n${JSON.stringify(out.slice(0, 200))}`);
});

test('실행 이력이 없는 작업도 안전하게 처리된다', () => {
  const out = buildFollowUpPrompt({ ...parent, runId: null }, '기능 추가');
  assert.match(out, /이어서 하는 작업/);
  assert.match(out, /기능 추가/);
  closeDb();
});
