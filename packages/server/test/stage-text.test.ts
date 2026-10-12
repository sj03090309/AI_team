import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M46: what a stage hands over.
 *
 * The SDK's final `result` repeats the last streamed assistant message, and it
 * used to be appended anyway — every report stored twice, every `[교훈]` line
 * harvested twice (and so counted as "learned again"). The narration in front
 * of the report also filled the summary caps, so the next stage was handed
 * "먼저 파일을 읽겠습니다…" instead of what had been built.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-stage-text-'));
process.env.DB_PATH = join(dir, 'db.sqlite');

const { assembleStageText } = await import('../src/engine/claude-agent.js');
const { addLessons, extractLessons, getLessons, repairDoubleCountedLessons } = await import(
  '../src/owner/lessons.js'
);
const { closeDb } = await import('../src/db/index.js');

const SPEC = [
  '## 스펙: HTTPS push 실패 시 fallback',
  '',
  '### 수용 기준',
  '1. push 성공 → 아무 출력 없음',
  '2. push 실패 → 수동 명령 안내',
  '',
  '- [교훈:backend] stdout은 hook JSON 전용이라 로그는 반드시 stderr로 보내야 한다.',
].join('\n');

test('마지막 메시지와 같은 최종 결과는 두 번 붙이지 않는다', () => {
  const { text, report } = assembleStageText(['코드베이스 파악 완료. 스펙 작성합니다.', SPEC], SPEC);
  assert.equal(text.split('## 스펙').length - 1, 1, '스펙은 한 번만 들어가야 한다');
  assert.equal(report.split('## 스펙').length - 1, 1);
});

test('블록 사이에 빈 줄을 넣어 문장이 붙지 않게 한다', () => {
  const { text } = assembleStageText(['스펙 작성합니다.', '---\n## 스펙'], null);
  assert.ok(!text.includes('작성합니다.---'), `붙어 버렸다: ${text}`);
  assert.ok(text.includes('작성합니다.\n\n---'));
});

test('보고서는 앞쪽 진행 중계가 아니라 마지막 보고다', () => {
  const narration = ['작업을 시작하겠습니다. 먼저 관련 파일들을 읽어 현재 상태를 파악합니다.', '이제 git 상태를 확인합니다.'];
  const final = `구현 완료.\n\n${'세션 종료 훅에 pushWithFallback을 추가했고 테스트 9개가 통과합니다. '.repeat(10)}`;
  const { report } = assembleStageText([...narration, final], final);
  assert.ok(report.startsWith('구현 완료.'), `보고가 진행 중계로 시작한다: ${report.slice(0, 40)}`);
  assert.ok(!report.includes('작업을 시작하겠습니다'));
});

test('마지막 말이 너무 짧으면 바로 앞 블록까지 붙여 읽을 거리를 만든다', () => {
  const body = '변경 요약: '.padEnd(500, '가');
  const { report } = assembleStageText(['처음 읽기', body, '완료했습니다.'], '완료했습니다.');
  assert.ok(report.includes('변경 요약'), '짧은 마무리 앞의 실제 요약이 함께 와야 한다');
  assert.ok(report.endsWith('완료했습니다.'));
  assert.ok(!report.includes('처음 읽기'), '필요한 만큼만 거슬러 올라간다');
});

test('스트리밍이 없고 최종 결과만 있으면 그것이 보고다', () => {
  const { text, report } = assembleStageText([], '승인 — 문제 없음');
  assert.equal(text, '승인 — 문제 없음');
  assert.equal(report, '승인 — 문제 없음');
});

test('한 보고서 안에서 같은 교훈이 두 번 나와도 한 번 배운 것이다', () => {
  // The exact shape the duplicated report used to produce.
  const doubled = `${SPEC}\n\n${SPEC}`;
  const result = addLessons(extractLessons(doubled, 'backend'), null);
  assert.equal(result.added, 1);
  assert.equal(result.reinforced, 0, '같은 보고서 안의 반복은 "다시 배움"이 아니다');
  const [lesson] = getLessons();
  assert.equal(lesson.hits, 1);

  // A later run learning it again IS a repeat.
  const again = addLessons(extractLessons(SPEC, 'qa'), null);
  assert.equal(again.reinforced, 1);
  assert.equal(getLessons()[0].hits, 2);
});

test('보안 담당 태그도 알아듣는다', () => {
  const [l] = extractLessons('- [교훈:security] 토큰은 로그에 남기지 않는다.', 'security');
  assert.deepEqual(l.roles, ['security']);
});

test('두 번 세어진 교훈(정확히 2)은 한 번만 바로잡는다', () => {
  // State left by the old counting: hits=2 means "seen once, counted twice".
  addLessons(extractLessons('- [교훈] 두 번 세어진 교훈이다.', 'pm'), null);
  addLessons(extractLessons('- [교훈] 두 번 세어진 교훈이다.', 'pm'), null);
  for (let i = 0; i < 3; i++) addLessons(extractLessons('- [교훈] 정말 자주 반복된 교훈이다.', 'pm'), null);

  const before = getLessons();
  const doubled = before.filter((l) => l.hits === 2).length;
  assert.ok(doubled >= 1);

  const fixed = repairDoubleCountedLessons();
  assert.equal(fixed, doubled);
  const after = getLessons();
  assert.ok(after.every((l) => l.hits !== 2), '2는 남지 않는다');
  assert.equal(after.find((l) => l.text.startsWith('정말 자주'))?.hits, 3, '3 이상은 건드리지 않는다');

  // Second boot: nothing more to do, even if a genuine 2 appears later.
  addLessons(extractLessons('- [교훈] 두 번 세어진 교훈이다.', 'pm'), null);
  assert.equal(repairDoubleCountedLessons(), 0, '한 번만 돈다');
  closeDb();
});
