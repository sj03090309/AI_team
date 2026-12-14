import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initWorkspace, useTestDb } from './helpers.js';

/**
 * M62: 검증 안 된 결과가 "완료"로 나가지 않게, 판정은 판정 줄에서 읽는다.
 * 판정을 못 찾으면 승인이 아니다.
 */

useTestDb('aiteam-verdicts-', { fakeEngine: true });

const { parseReviewVerdict, parseQaVerdict, parseBlocked, keepVerdictLines } = await import(
  '../src/orchestrator/verdicts.js'
);
const { verdictNeedsRework } = await import('../src/orchestrator/rework.js');
const { truncate } = await import('../src/orchestrator/context.js');
const { runFakeAgentStage } = await import('../src/engine/fake-engine.js');

const PREAMBLE = `실제 파일을 직접 읽고 확인했습니다. ${'테스트를 돌리고 변경 범위를 하나씩 대조했습니다. '.repeat(30)}\n\n`;

test('운영 DB에서 나온 판정 형식을 그대로 읽는다', () => {
  assert.ok(PREAMBLE.length > 600);
  const cases: Array<[string, 'approved' | 'needs-changes']> = [
    ['## 판정: 조건부 승인', 'needs-changes'],
    ['## 판정: 반려', 'needs-changes'],
    ['### **반려** — GitHub push 미완료, 원격에 커밋이 없다', 'needs-changes'],
    ['**승인**', 'approved'],
    ['## 반려', 'needs-changes'],
    ['**조건부 승인** — 23개 테스트 전부 통과했지만 한 곳이 남았다', 'needs-changes'],
    [`${PREAMBLE}## 판정: 승인\n핵심 근거: 요청대로 동작합니다.`, 'approved'],
    [`${PREAMBLE}## 판정: 조건부 승인`, 'needs-changes'],
    [`${PREAMBLE}---\n\n**반려**`, 'needs-changes'],
    [`${PREAMBLE}**승인**`, 'approved'],
  ];
  for (const [text, want] of cases) {
    assert.equal(parseReviewVerdict(text), want, text.slice(-60));
    assert.equal(verdictNeedsRework(text), want === 'needs-changes', text.slice(-60));
  }
});

test('마크다운 표시·말끝·거절 표현', () => {
  for (const t of ['판정: 승인', '**판정:** 승인', '> `판정: 승인`', '- 승인.', '✅ 승인', '## 최종 판정 — 승인', '승인합니다.', '판정：승인 (추가 지적 없음)']) {
    assert.equal(parseReviewVerdict(t), 'approved', t);
  }
  for (const t of ['승인 불가', '판정: 승인 보류', '**승인 거절** — 빌드가 깨짐', '판정: 승인 거부', '승인할 수 없습니다.', '판정: 승인하지 않습니다', '판정: 승인(조건부)', '판정: 반려합니다', '승인 불가능합니다']) {
    assert.equal(parseReviewVerdict(t), 'needs-changes', t);
  }
});

test('"판정:" 줄이 판정어만 있는 줄보다 우선하고, 여러 개면 마지막 것', () => {
  assert.equal(parseReviewVerdict('판정: 승인\n\n## 반려\n해당 없음'), 'approved');
  assert.equal(parseReviewVerdict('판정: 반려\n고친 뒤 다시 확인함\n판정: 승인'), 'approved');
  assert.equal(parseReviewVerdict('판정: 승인\n다시 보니\n판정: 조건부 승인'), 'needs-changes');
  // 판정 줄이 없으면 판정어 줄 중 가장 엄한 것.
  assert.equal(parseReviewVerdict('승인\n\n조건부 승인'), 'needs-changes');
});

test('서버가 세션을 건너뛰며 남긴 요약은 승인이다', () => {
  assert.equal(parseReviewVerdict('자동 승인: 변경이 4줄로 작아 리뷰 세션을 생략했어요 (토큰 절약).'), 'approved');
  assert.equal(parseReviewVerdict('자동 통과: 바뀐 코드가 없어 보안 점검 세션을 생략했어요 (토큰 절약).'), 'approved');
});

test('판정 줄이 없으면 승인으로 치지 않는다 — 앞부분의 반려는 그대로 잡는다', () => {
  for (const t of ['', '검토를 마쳤습니다. 문제 없어 보입니다.', '[fake techlead] done', '승인 기준을 확인했습니다', '판정: 승인 / 거절', '판정: 승인…']) {
    assert.equal(parseReviewVerdict(t), 'unknown', t);
  }
  assert.equal(parseReviewVerdict('확인 결과 이대로는 반려해야 합니다.'), 'needs-changes');
  assert.equal(parseReviewVerdict('이건 조건부 승인에 해당합니다.'), 'needs-changes');
  assert.equal(parseReviewVerdict(`${PREAMBLE}지난번에는 반려였습니다.`), 'unknown');
  assert.equal(verdictNeedsRework('검토를 마쳤습니다.'), false);
});

test('QA 판정: 새 첫 줄 형식과, 마지막 줄에 적던 예전 형식', () => {
  for (const t of [
    'QA 판정: 통과\n\n| 기준 | 결과 |',
    '**QA 판정: 통과**',
    '## 결과\n- 기준 1: 통과\n\n전부 통과',
    '**전체 판정: 전부 통과** (15/15)',
    '## 전체 판정 — 전부 통과',
    '판정: 0건 실패',
    'QA 판정: 실패\n고친 뒤 다시 돌림\nQA 판정: 통과',
  ]) {
    assert.equal(parseQaVerdict(t), 'passed', t);
  }
  for (const t of [
    'QA 판정: 실패',
    'QA 판정: 통과하지 못함',
    '전체 판정: 1건 실패',
    '**2건 실패**',
    '전체: 5건 통과, 1건 실패',
    '전부 통과\n\n다시 확인함\n\n전체 판정: 1건 실패',
    // "QA 판정:" 줄은 예전 형식의 줄보다 우선한다.
    'QA 판정: 실패\n\n전부 통과',
  ]) {
    assert.equal(parseQaVerdict(t), 'failed', t);
  }
  for (const t of [
    '',
    '[fake qa] done',
    '테스트를 돌렸습니다',
    '| 기준 1 | 통과 |',
    '통과',
    '23개 테스트 전부 통과했다고 하는데 직접 확인하지는 못함',
    '전체 판정 (전부 통과 / N건 실패)를 적어야 한다',
    '자동 승인: 변경이 4줄로 작아 QA 세션을 생략했어요 (토큰 절약).',
  ]) {
    assert.equal(parseQaVerdict(t), 'unknown', t);
  }
});

test('막힘 줄의 이유', () => {
  assert.equal(parseBlocked('한 만큼만 남겼어요.\n**막힘**: 테스트가 요구와 반대를 기대해요'), '테스트가 요구와 반대를 기대해요');
  assert.equal(parseBlocked('- `막힘: API 키가 없어요`'), 'API 키가 없어요');
  assert.equal(parseBlocked('막힘: 첫째\n막힘: `src/*.ts`가 없어요'), 'src/*.ts가 없어요');
  for (const t of ['', '막힘:', '막힘: 없음', '진행 중 막힘: 없었음', '다 됐어요']) {
    assert.equal(parseBlocked(t), null, t);
  }
});

test('잘라도 판정·QA 판정·막힘 줄은 남는다', () => {
  const full = `${PREAMBLE.repeat(3)}## 판정: 조건부 승인\nQA 판정: 실패\n막힘: 키가 없어요`;
  const cut = truncate(full, 2000);
  assert.ok(!cut.includes('판정: 조건부 승인'), '자르면 사라지는 상황이어야 한다');
  const kept = keepVerdictLines(full, cut);
  assert.equal(parseReviewVerdict(kept), 'needs-changes');
  assert.equal(parseQaVerdict(kept), 'failed');
  assert.equal(parseBlocked(kept), '키가 없어요');
  assert.ok(kept.startsWith('## 판정: 조건부 승인\nQA 판정: 실패\n막힘: 키가 없어요\n'));
  assert.ok(kept.endsWith(cut), '잘린 본문은 그대로');
});

test('남아 있으면 그대로 두고, 앞에 남은 옛 판정이 이기지 않게 한다', () => {
  const short = '판정: 승인\n핵심 근거: 좋아요';
  assert.equal(keepVerdictLines(short, short), short);
  assert.equal(keepVerdictLines('판정 없음', '판정 없음'), '판정 없음');

  const changed = `판정: 반려\n${PREAMBLE.repeat(3)}판정: 승인`;
  assert.equal(parseReviewVerdict(keepVerdictLines(changed, truncate(changed, 1500))), 'approved');
  const worse = `판정: 승인\n${PREAMBLE.repeat(3)}판정: 반려`;
  assert.equal(parseReviewVerdict(keepVerdictLines(worse, truncate(worse, 1500))), 'needs-changes');
  // 판정 줄 한가운데서 잘려도 승인으로 뒤집히지 않는다.
  const midway = '검토함\n판정: 승인 불가';
  assert.equal(parseReviewVerdict(keepVerdictLines(midway, truncate(midway, 10))), 'needs-changes');
});

/* ------------------------------- fake engine ------------------------------- */

async function fakeReport(stage: string, env: Record<string, string> = {}): Promise<string> {
  Object.assign(process.env, env);
  try {
    const result = await runFakeAgentStage({
      stage,
      systemPrompt: '',
      promptText: '',
      modelId: 'fake',
      cwd: initWorkspace(),
      maxTurns: 1,
      runId: randomUUID(),
    });
    return result.report;
  } finally {
    for (const key of Object.keys(env)) delete process.env[key];
  }
}

test('가짜 엔진: 팀장 승인·QA 통과가 기본이고, 환경 변수로 다른 끝을 흉내 낸다', async () => {
  assert.equal(parseReviewVerdict(await fakeReport('techlead')), 'approved');
  assert.equal(parseQaVerdict(await fakeReport('qa')), 'passed');
  assert.equal(parseBlocked(await fakeReport('backend')), null);

  const rejected = await fakeReport('techlead', { AITEAM_TEST_REJECT_STAGE: 'techlead' });
  assert.equal(parseReviewVerdict(rejected), 'needs-changes');
  const silent = await fakeReport('techlead', { AITEAM_TEST_NO_VERDICT_STAGE: 'techlead' });
  assert.equal(parseReviewVerdict(silent), 'unknown');
  assert.equal(parseQaVerdict(await fakeReport('qa', { AITEAM_TEST_QA_FAIL: '1' })), 'failed');
  assert.match(parseBlocked(await fakeReport('backend', { AITEAM_TEST_BLOCKED_STAGE: 'backend' })) ?? '', /\[fake\]/);
});
