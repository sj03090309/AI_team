import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTask } from '../src/presets/compose.js';

const stagesOf = (prompt: string) => planTask(prompt).preset.stages.map((s) => s.stage);

test('캘린더 웹사이트 → 백엔드와 UI가 한 작업에서 모두 처리된다', () => {
  const plan = planTask('캘린더 웹사이트를 만들어줘. 일정 추가/삭제하고 월별로 볼 수 있게.');
  assert.equal(plan.kind, 'fullstack');
  const stages = plan.preset.stages.map((s) => s.stage);
  assert.ok(stages.includes('backend'), `백엔드 없음: ${stages}`);
  assert.ok(stages.includes('frontend'), `프론트엔드 없음: ${stages}`);
  // 두 코드 스테이지가 서로 다른 산출물 타입이어야 재개 시 덮어쓰지 않음
  const produced = plan.preset.stages.map((s) => s.produces);
  assert.equal(new Set(produced).size, produced.length, `산출물 타입 중복: ${produced}`);
});

test('작은 작업 → 1명만 투입 (클로드 코드 단독과 동일 비용)', () => {
  assert.deepEqual(stagesOf('오타 하나 고쳐줘'), ['backend']);
  assert.deepEqual(stagesOf('버튼 색만 파란색으로 바꿔줘'), ['frontend']);
});

test('작은 작업에는 PM·QA·리뷰가 붙지 않는다 (토큰 낭비 방지)', () => {
  for (const p of ['오타 수정', '변수 이름만 바꿔줘', '주석 한 줄 추가']) {
    const stages = stagesOf(p);
    assert.equal(stages.length, 1, `${p} → ${stages}`);
  }
});

test('큰 작업에는 전체 팀이 붙는다', () => {
  const stages = stagesOf('인증 시스템 전체를 처음부터 새로 만들어줘. OAuth와 세션 관리 포함.');
  for (const expected of ['pm', 'qa', 'techlead']) {
    assert.ok(stages.includes(expected), `${expected} 없음: ${stages}`);
  }
});

test('UI 작업은 프론트엔드에게, 백엔드 작업은 백엔드에게', () => {
  assert.ok(stagesOf('로그인 화면 레이아웃을 반응형으로 개선해줘. 모바일에서 깨지는 부분 수정.').includes('frontend'));
  assert.ok(stagesOf('사용자 조회 API 엔드포인트에 페이지네이션을 추가해줘.').includes('backend'));
});

test('빌드 문제는 데브옵스에게 가고 QA는 생략된다', () => {
  const stages = stagesOf('pnpm build가 실패해. tsconfig 설정 문제인 것 같은데 고쳐줘.');
  assert.ok(stages.includes('devops'), `데브옵스 없음: ${stages}`);
  assert.ok(!stages.includes('qa'), `빌드 수리에 QA 불필요: ${stages}`);
});

test('"만들어줘"는 build 수리가 아니라 실제 개발이다 (실전에서 오분류됐던 케이스)', () => {
  // "패키지/의존성"이 들어가도 생성 작업이면 devops가 아니라 backend + QA로.
  const plugin = stagesOf(
    '클로드 코드 플러그인을 만들어줘. 의존성 없는 훅 스크립트로. 외부 패키지 설치 금지.',
  );
  assert.ok(!plugin.includes('devops'), `플러그인 생성이 devops로 갔음: ${plugin}`);
  assert.ok(plugin.includes('backend'), `백엔드 없음: ${plugin}`);
  assert.ok(plugin.includes('qa'), `생성 작업엔 QA가 있어야: ${plugin}`);
});

test('build는 수리 신호가 있을 때만 (빌드 키워드 단독으로는 부족)', () => {
  // 수리 신호 없는 순수 언급은 build가 아님
  assert.ok(!stagesOf('의존성 목록을 정리하는 유틸을 만들어줘').includes('devops'));
  // 수리 신호가 있으면 build
  assert.ok(stagesOf('eslint 설정이 깨졌어 고쳐줘').includes('devops'));
});

test('모든 파이프라인에서 산출물 타입이 유일하다 (재개 정확성)', () => {
  const prompts = [
    '캘린더 웹사이트 만들어줘',
    '오타 수정',
    '인증 시스템 전체 재설계',
    '로그인 화면 반응형으로 개선하고 다크모드 추가',
    'build 실패 고쳐줘',
    '사용자 API에 필터 추가',
  ];
  for (const p of prompts) {
    const produced = planTask(p).preset.stages.map((s) => s.produces);
    assert.equal(new Set(produced).size, produced.length, `${p} → 중복: ${produced}`);
  }
});

test('소비하는 부모 산출물은 반드시 앞선 스테이지가 만든다', () => {
  const prompts = [
    '캘린더 웹사이트 만들어줘',
    '인증 시스템 전체 재설계',
    '로그인 화면 반응형 개선하고 애니메이션 추가',
    'build 실패 고쳐줘',
    '사용자 API에 필터 추가해줘 조건이 좀 많아',
  ];
  for (const p of prompts) {
    const produced = new Set<string>();
    for (const s of planTask(p).preset.stages) {
      for (const c of s.consumes) {
        assert.ok(produced.has(c), `${p}: "${s.stage}"가 아직 없는 "${c}"를 요구함`);
      }
      produced.add(s.produces);
    }
  }
});
