import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-lessons-')), 'l.db');

const { getDb, closeDb } = await import('../src/db/index.js');
getDb();
const { extractLessons, addLessons, getLessons, renderLessonsForPrompt } = await import(
  '../src/owner/lessons.js'
);

test('보고서에서 [교훈] 줄만 뽑는다', () => {
  const report = [
    '승인 — 잘 만들었다.',
    '- [개선] 에러 메시지 개선 :: 스택만 노출됨',
    '- [교훈] SessionEnd 훅은 stdin 파싱 실패 시 exit 0으로 끝내야 한다',
    '일반 설명 줄',
    '* [교훈] 훅 스크립트는 의존성 없이 node 단독 실행 가능해야 한다',
  ].join('\n');
  const got = extractLessons(report, 'techlead');
  assert.equal(got.length, 2);
  assert.match(got[0].text, /SessionEnd/);
  assert.equal(got[0].source, 'techlead');
});

test('축적 + 중복 제거 + PM 프롬프트 주입', () => {
  assert.equal(addLessons([{ text: '교훈 A', source: 'ceo' }]), 1);
  assert.equal(addLessons([{ text: '교훈 A', source: 'ceo' }]), 0); // 중복
  assert.equal(addLessons([{ text: '교훈 B', source: 'techlead' }]), 1);

  const stored = getLessons();
  assert.equal(stored.length, 2);

  const prompt = renderLessonsForPrompt();
  assert.match(prompt, /팀이 지난 작업들에서 얻은 교훈/);
  assert.match(prompt, /교훈 A/);
  assert.match(prompt, /교훈 B/);
});

test('정리', () => { closeDb(); });
