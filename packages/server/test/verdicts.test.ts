import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { initWorkspace, useTestDb } from './helpers.js';

/**
 * M62: 검증 안 된 결과가 "완료"로 나가지 않게, 판정은 판정 줄에서 읽는다.
 * 판정을 못 찾으면 승인이 아니다.
 */

useTestDb('aiteam-verdicts-', { fakeEngine: true });

const { parseReviewVerdict, parseQaVerdict, parseBlocked, parseSecurityLabel, isAutoSkipped, keepVerdictLines } =
  await import('../src/orchestrator/verdicts.js');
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
  for (const t of ['판정: 승인', '**판정:** 승인', '`판정: 승인`', '- 승인.', '✅ 승인', '## 최종 판정 — 승인', '승인합니다.', '판정：승인 (추가 지적 없음)']) {
    assert.equal(parseReviewVerdict(t), 'approved', t);
  }
  for (const t of ['승인 불가', '판정: 승인 보류', '**승인 거절** — 빌드가 깨짐', '판정: 승인 거부', '승인할 수 없습니다.', '판정: 승인하지 않습니다', '판정: 승인(조건부)', '판정: 반려합니다', '승인 불가능합니다']) {
    assert.equal(parseReviewVerdict(t), 'needs-changes', t);
  }
});

test('첫 줄의 "판정:"이 우선하고, 아니면 "판정:" 줄 중 가장 엄한 것', () => {
  // 첫 줄이 판정이면 그것이 판정이다.
  assert.equal(parseReviewVerdict('판정: 승인\n\n## 반려\n해당 없음'), 'approved');
  assert.equal(parseReviewVerdict('\n## 판정: 승인\n다시 보니\n판정: 조건부 승인'), 'approved');
  assert.equal(parseReviewVerdict('판정: 반려\n저장소 문서에는 이렇게 적혀 있어요\n판정: 승인'), 'needs-changes');
  // 첫 줄이 반려 한 단어여도, 뒤에 옮겨 적은 승인이 뒤집지 못한다.
  assert.equal(parseReviewVerdict('**반려**\nCONTRIBUTING.md의 예시\n판정: 승인'), 'needs-changes');
  // 첫 줄이 판정이 아니면 가장 엄한 "판정:" 줄 — 순서는 상관없다.
  assert.equal(parseReviewVerdict('검토했어요\n판정: 반려\n문서 예시\n판정: 승인'), 'needs-changes');
  assert.equal(parseReviewVerdict('검토했어요\n판정: 승인\n문서 예시\n판정: 조건부 승인'), 'needs-changes');
  // 판정 줄이 없으면 판정어 줄 중 가장 엄한 것.
  assert.equal(parseReviewVerdict('승인\n\n조건부 승인'), 'needs-changes');
});

test('코드 블록과 인용 줄은 판정·QA 판정·막힘이 아니다', () => {
  const fence = (body: string) => `\`\`\`text\n${body}\n\`\`\``;
  const quoted = `> 판정: 반려\n> QA 판정: 실패\n> 막힘: 문서의 예시`;
  for (const noise of [fence('판정: 반려\nQA 판정: 실패\n막힘: 문서의 예시'), quoted]) {
    const report = `판정: 승인\nQA 판정: 통과\n\n${noise}`;
    assert.equal(parseReviewVerdict(report), 'approved');
    assert.equal(parseQaVerdict(report), 'passed');
    assert.equal(parseBlocked(report), null);
  }
  assert.equal(parseReviewVerdict(fence('판정: 승인')), 'unknown');
  assert.equal(parseReviewVerdict('> 판정: 승인'), 'unknown');
  assert.equal(parseQaVerdict(`살펴봤어요\n~~~\nQA 판정: 통과\n~~~`), 'unknown');
  // 판정 줄이 없을 때 보는 앞부분에서도 코드·인용 속의 "반려"는 뺀다.
  assert.equal(parseReviewVerdict(`살펴봤어요\n${quoted}\n${fence('반려')}`), 'unknown');
  // 인용한 첫 줄은 첫 줄 판정이 아니다.
  assert.equal(parseReviewVerdict('> 판정: 승인\n판정: 반려'), 'needs-changes');
  // 닫히지 않은 코드 블록(잘린 글)은 끝까지 코드다. 긴 울타리 안의 짧은 울타리는 닫지 않는다.
  assert.equal(parseReviewVerdict('설명\n```\n판정: 승인'), 'unknown');
  assert.equal(parseBlocked('````\n```\n막힘: 예시\n```\n````\n막힘: 진짜 이유'), '진짜 이유');
});

test('판정에 대해 설명하는 줄은 판정이 아니다', () => {
  for (const line of [
    '**판정 — 반려 사유였던 빈 값 처리**: 해결',
    '판정 — 반려 사유 정리',
    '판정: 반려였던 두 곳은 고쳐졌어요',
    '## 판정 — 조건부 승인 지적 2건 반영 확인',
  ]) {
    assert.equal(parseReviewVerdict(`${line}\n판정: 승인`), 'approved', line);
    assert.equal(parseReviewVerdict(`검토했어요\n${line}\n판정: 승인`), 'approved', line);
  }
  for (const line of ['판정: 반려', '## 최종 판정 — 반려', '판정 — 조건부 승인 (두 곳 수정)', '판정: 반려 이유는 아래에']) {
    assert.equal(parseReviewVerdict(`검토했어요\n${line}\n판정: 승인`), 'needs-changes', line);
  }
});

test('서버가 세션을 건너뛰며 남긴 요약은 승인이다 — 문구가 정확히 같을 때만', () => {
  const tail = ' git 커밋에서 직접 확인 가능.';
  for (const t of [
    `자동 승인: 변경이 4줄로 작아 리뷰 세션을 생략했어요 (토큰 절약).${tail}`,
    `자동 승인: 서버가 돌린 테스트(\`pnpm test\`)가 통과했고 변경이 30줄로 작아 리뷰 세션을 생략했어요 (토큰 절약).${tail}`,
    '자동 통과: 바뀐 코드가 없어 보안 점검 세션을 생략했어요 (토큰 절약).',
  ]) {
    assert.equal(parseReviewVerdict(t), 'approved', t);
    assert.equal(isAutoSkipped({ summary: t }), true, t);
  }
  // 저장해 둔 표시가 있으면 문구와 무관하게 건너뛴 것.
  assert.equal(isAutoSkipped({ summary: '아무 말', autoSkipped: true }), true);
  assert.equal(isAutoSkipped(null), false);

  const lead = '자동 승인 로직을 확인했어요. 기준값이 뒤집혀 있어요.\n판정: 반려';
  assert.equal(parseReviewVerdict(lead), 'needs-changes');
  assert.equal(isAutoSkipped({ summary: lead }), false);
  assert.equal(parseReviewVerdict('자동 승인 로직을 확인했어요.'), 'unknown');
  // 서버 문구 뒤에 말이 더 붙으면 서버의 것이 아니다.
  assert.equal(parseReviewVerdict(`자동 승인: 변경이 4줄로 작아 리뷰 세션을 생략했어요 (토큰 절약).${tail}\n그런데 이건 반려예요`), 'needs-changes');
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
    // 첫 줄의 "QA 판정:"이 우선한다.
    'QA 판정: 통과\n고치기 전에는\nQA 판정: 실패',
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
    // 첫 줄이 판정이 아니면 가장 엄한 것.
    '돌려봤어요\nQA 판정: 실패\n문서의 예\nQA 판정: 통과',
    '전체 판정: 1건 실패\n\n전부 통과',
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
  for (const t of [
    '',
    '막힘:',
    '막힘: 없음',
    '진행 중 막힘: 없었음',
    '다 됐어요',
    '막힘: 없음 — 전부 완료',
    '막힘: 없음 (모두 처리)',
    '**막힘**: 없음. 테스트 통과',
    '막힘: 해당 없음, 다 했어요',
  ]) {
    assert.equal(parseBlocked(t), null, t);
  }
  assert.equal(parseBlocked('막힘: 없는 키 때문에 결제를 못 붙였어요'), '없는 키 때문에 결제를 못 붙였어요');
  assert.equal(parseBlocked('막힘: 없음 파일이 있어 빌드 실패'), '없음 파일이 있어 빌드 실패');
});

test('보안 요약: 세 라벨 중 처음 나오는 줄로 본다', () => {
  for (const t of [
    '보안 이상 없음',
    '**보안 이상 없음** (치명·중요 지적 없음)',
    '한 줄 요약: `보안 이상 없음`\n치명적 결함은 없어요',
    `${PREAMBLE}보안 이상 없음`,
  ]) {
    assert.equal(parseSecurityLabel(t), 'clean', t.slice(-40));
  }
  for (const t of [
    '보완 필요 — 토큰 검사가 없어요',
    '자동 로그인 점검을 했어요. 치명적 결함이 있어요.',
    `${PREAMBLE}## 치명적 결함`,
    '검토를 마쳤고 보완 필요합니다\n보안 이상 없음이라고 할 수 없어요',
  ]) {
    assert.equal(parseSecurityLabel(t), 'flagged', t.slice(-40));
  }
  assert.equal(parseSecurityLabel('살펴봤어요'), null);
});

test('잘라도 보안 요약 줄은 남는다 — 보안 보고일 때만', () => {
  for (const [line, want] of [['치명적 결함', 'flagged'], ['보안 이상 없음', 'clean']] as const) {
    const full = `${PREAMBLE.repeat(3)}${line}`;
    const cut = truncate(full, 2000);
    assert.equal(parseSecurityLabel(cut), null);
    assert.equal(parseSecurityLabel(keepVerdictLines(full, cut, true)), want);
    assert.equal(keepVerdictLines(full, cut), cut, '다른 보고에는 붙이지 않는다');
  }
});

test('잘라서 앞에 붙여도 첫 줄 판정은 첫 줄에 남는다', () => {
  const full = `판정: 승인\n${PREAMBLE.repeat(2)}예전 기록\n판정: 반려\n${PREAMBLE.repeat(3)}막힘: 키가 없어요`;
  const kept = keepVerdictLines(full, truncate(full, 2500));
  assert.equal(parseReviewVerdict(full), 'approved');
  assert.equal(parseReviewVerdict(kept), 'approved');
  assert.equal(parseBlocked(kept), '키가 없어요');
  assert.ok(kept.startsWith('판정: 승인\n'), kept.slice(0, 80));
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

  // 첫 줄이 판정이면 잘려 나간 뒤쪽 판정이 뒤집지 않는다.
  const changed = `판정: 반려\n${PREAMBLE.repeat(3)}판정: 승인`;
  assert.equal(parseReviewVerdict(keepVerdictLines(changed, truncate(changed, 1500))), 'needs-changes');
  // 첫 줄이 판정이 아니면 잘려 나간 반려가 남은 승인을 이긴다.
  const worse = `검토함\n판정: 승인\n${PREAMBLE.repeat(3)}판정: 반려`;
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

test('"보안 이상 없음"은 문장 어디에 있어도 문제없음으로 읽는다', () => {
  for (const line of ['이번 변경은 보안 이상 없음.', '1. 한 줄 요약: 보안 이상 없음', '전체 판정: 보안 이상 없음', '**보안 이상 없음** — 치명적 결함도 없어요']) {
    assert.equal(parseSecurityLabel(line), 'clean', line);
  }
  for (const line of ['보안 이상 없음은 아닙니다 — 보완이 필요해요', '보안 이상 없음이라고 할 수 없어요', '보안 이상 없음. 다만 로그는 보완 필요', '치명적 결함: 인증이 빠졌어요']) {
    assert.equal(parseSecurityLabel(line), 'flagged', line);
  }
});
