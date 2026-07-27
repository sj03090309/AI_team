import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-lessons-')), 'l.db');

const { getDb, closeDb } = await import('../src/db/index.js');
getDb();
const { extractLessons, addLessons, getLessons, renderLessonsForPrompt, selectLessonsFor } =
  await import('../src/owner/lessons.js');

/** Wipes the lesson row so each test starts from a known state. */
function reset(): void {
  getDb().prepare("DELETE FROM memory WHERE scope = 'team' AND key = 'lessons'").run();
}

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

test('[교훈:역할] 태그로 대상 직원을 지정할 수 있다', () => {
  const got = extractLessons(
    [
      '- [교훈:frontend] 포커스 링을 지우면 키보드 사용자가 길을 잃는다',
      '- [교훈:frontend,qa] 빈 목록 상태를 항상 확인해라',
      '- [교훈:없는역할] 알 수 없는 역할은 무시하고 전체 대상으로 둔다',
    ].join('\n'),
    'techlead',
  );

  assert.deepEqual(got[0].roles, ['frontend']);
  assert.deepEqual(got[1].roles, ['frontend', 'qa']);
  assert.deepEqual(got[2].roles, [], '모르는 역할은 버리고 전체 대상이 된다');
  assert.match(got[2].text, /알 수 없는 역할/);
});

test('같은 교훈을 다시 배우면 버리지 않고 횟수를 올린다', () => {
  reset();
  assert.deepEqual(addLessons([{ text: '교훈 A', source: 'ceo' }]), { added: 1, reinforced: 0 });

  // The old behaviour dropped this outright, throwing away the single most
  // useful signal: the team keeps failing to apply it.
  assert.deepEqual(addLessons([{ text: '교훈 A', source: 'techlead' }]), {
    added: 0,
    reinforced: 1,
  });
  // Trivial rewording (punctuation / spacing / case) is the same lesson.
  assert.deepEqual(addLessons([{ text: '  교훈   A.  ', source: 'qa' }]), {
    added: 0,
    reinforced: 1,
  });

  const stored = getLessons();
  assert.equal(stored.length, 1, '중복은 새 항목을 만들지 않는다');
  assert.equal(stored[0].hits, 3, '세 번 배웠으니 hits = 3');
});

test('반복된 교훈이 최신 교훈보다 먼저 주입된다', () => {
  reset();
  addLessons([{ text: '반복되는 문제', source: 'techlead' }]);
  addLessons([{ text: '반복되는 문제', source: 'techlead' }]);
  addLessons([{ text: '반복되는 문제', source: 'techlead' }]);
  addLessons([{ text: '방금 배운 사소한 것', source: 'qa' }]);

  const picked = selectLessonsFor('backend');
  assert.equal(picked[0].text, '반복되는 문제', 'hits가 높은 것이 1순위');

  const prompt = renderLessonsForPrompt('backend');
  assert.match(prompt, /반복되는 문제 \(3번 반복된 교훈\)/, '반복 횟수를 프롬프트에 드러낸다');
});

test('역할이 지정된 교훈은 그 직원에게만 간다', () => {
  reset();
  addLessons([{ text: '포커스 링을 지우지 마라', source: 'techlead', roles: ['frontend'] }]);
  addLessons([{ text: '모두에게 해당되는 교훈', source: 'ceo' }]);

  const forFrontend = selectLessonsFor('frontend').map((l) => l.text);
  const forDevops = selectLessonsFor('devops').map((l) => l.text);

  assert.ok(forFrontend.includes('포커스 링을 지우지 마라'));
  assert.ok(forFrontend.includes('모두에게 해당되는 교훈'));
  assert.ok(
    !forDevops.includes('포커스 링을 지우지 마라'),
    '프론트엔드 교훈을 데브옵스 프롬프트에 넣는 건 토큰 낭비다',
  );
  assert.ok(forDevops.includes('모두에게 해당되는 교훈'));
});

test('이 프로젝트에서 배운 교훈이 일반 교훈보다 먼저 온다', () => {
  reset();
  addLessons([{ text: '일반적인 교훈', source: 'ceo' }], null);
  addLessons([{ text: '이 레포 전용 함정', source: 'backend' }], '/tmp/project-x');

  const picked = selectLessonsFor('backend', '/tmp/project-x');
  assert.equal(picked[0].text, '이 레포 전용 함정');

  const prompt = renderLessonsForPrompt('backend', '/tmp/project-x');
  assert.match(prompt, /이 레포 전용 함정.*\[이 프로젝트\]/);

  // In a different repo it is still known, just not prioritised.
  assert.equal(selectLessonsFor('backend', '/tmp/other')[0].text, '일반적인 교훈');
});

test('교훈이 없으면 빈 문자열 (프롬프트를 오염시키지 않는다)', () => {
  reset();
  assert.equal(renderLessonsForPrompt('pm'), '');
});

test('hits/roles 없이 저장된 옛 교훈도 그대로 읽힌다', () => {
  reset();
  // Exactly the shape written before this upgrade.
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO memory (id, scope, key, value, created_at, updated_at)
       VALUES ('team:lessons', 'team', 'lessons', @value, @now, @now)`,
    )
    .run({ value: JSON.stringify([{ text: '옛 형식 교훈', source: 'ceo', at: now }]), now });

  const stored = getLessons();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].hits, 1, 'hits가 없으면 1로 본다');
  assert.deepEqual(stored[0].roles, [], 'roles가 없으면 전체 대상');
  assert.equal(stored[0].workspacePath, null);
  assert.match(renderLessonsForPrompt('pm'), /옛 형식 교훈/);
});

test('정리', () => {
  closeDb();
});
