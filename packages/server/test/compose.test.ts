import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTask } from '../src/presets/compose.js';
import { listPresets } from '../src/presets/index.js';

const stagesOf = (prompt: string, opts = {}) => planTask(prompt, opts).preset.stages.map((s) => s.stage);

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
  const stages = stagesOf('인증 시스템을 처음부터 새로 만들고 기존 세션 구조는 전면 재설계해줘. OAuth 포함.');
  for (const expected of ['pm', 'qa', 'techlead']) {
    assert.ok(stages.includes(expected), `${expected} 없음: ${stages}`);
  }
});

test('큰 일의 신호가 하나뿐이면 전체 팀이 아니라 기획·구현·검토만 (M60)', () => {
  // 실제로 96~266자 요청이 이런 한 마디로 전체 팀(보안·디자인·QA·CEO)을 불렀다.
  for (const p of [
    '인증 시스템 전체를 처음부터 새로 만들어줘. OAuth와 세션 관리 포함.',
    '사내 공지 게시판을 구축해줘',
    '캘린더 웹사이트를 만들어줘. 일정 추가/삭제하고 월별로 볼 수 있게.',
    '클로드 코드 플러그인을 만들어줘',
    'build a todo app',
    '결제 모듈 리팩터링해줘',
  ]) {
    const plan = planTask(p);
    assert.equal(plan.size, 'medium', p);
    const stages = plan.preset.stages.map((s) => s.stage);
    for (const extra of ['designer', 'qa', 'ceo']) assert.ok(!stages.includes(extra), `${p} → ${stages}`);
    assert.ok(stages.includes('pm') && stages.includes('techlead'), `${p} → ${stages}`);
    assert.match(plan.reason, /신호가 하나뿐/);
  }
});

test('신호 두 개(구조 변경·새로 만들기·긴 요청 중)면 큰 작업, 이유에 둘 다 나온다 (M60)', () => {
  const plan = planTask('캘린더 웹사이트를 만들어줘. 기존 일정 저장 구조도 전면 재설계해서.');
  assert.equal(plan.size, 'large');
  assert.match(plan.reason, /구조를 크게 바꾸는 일이고, 사이트·앱·플러그인처럼 새로 만드는 일이라 팀 전체가 붙어요/);

  const long = `대시보드를 만들어줘. ${'요구사항이 많아요. '.repeat(60)}`;
  assert.ok(long.length > 600);
  assert.equal(planTask(long).size, 'large');
  // 길기만 한 요청은 신호 하나.
  assert.equal(planTask(`사용자 API에 필터를 추가해줘. ${'조건이 많아요. '.repeat(60)}`).size, 'medium');
});

test('주인이 고른 팀 구성은 그대로 — 혼자 빠르게·계획 먼저·이름 있는 구성 (M60)', () => {
  const big = '캘린더 웹사이트를 만들어줘. 기존 일정 저장 구조도 전면 재설계해서.';
  assert.ok(stagesOf(big).includes('ceo'));
  assert.deepEqual(stagesOf(big, { solo: true }), ['backend']);
  assert.equal(planTask('오타 고쳐줘', { planFirst: true }).size, 'medium');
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
  // M60: 신호 하나(새로 만들기)라 QA 없이 기획·구현·검토. 검토는 있어야 한다.
  assert.ok(plugin.includes('techlead'), `생성 작업엔 검토가 있어야: ${plugin}`);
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

/* ------------------------- M16: 보안 담당 투입 조건 ------------------------- */

test('로그인·결제·개인정보처럼 뚫리면 남의 것이 새는 작업엔 보안 담당이 붙는다', () => {
  for (const p of [
    '사용자 로그인 기능을 추가해줘. 이메일과 비밀번호로 인증하고 세션을 유지하게.',
    '결제 페이지를 만들어줘. 카드 정보를 받아서 주문을 생성해야 해.',
    '프로필 사진 업로드 기능 추가해줘',
  ]) {
    assert.ok(stagesOf(p).includes('security'), `보안 담당 없음: ${p} → ${stagesOf(p)}`);
  }
});

test('보안 담당은 팀장보다 먼저 보고, 팀장이 그 결과를 받아 최종 판정한다', () => {
  const preset = planTask(
    '사용자 로그인과 회원가입 API를 만들어줘. 이메일과 비밀번호로 인증하고 세션 토큰을 발급해서 ' +
      '유지해야 하고, 비밀번호는 반드시 해시로 저장해야 해. 로그아웃과 토큰 갱신도 필요하고, ' +
      '실패한 로그인 시도는 기록해두면 좋겠어.',
  ).preset;
  const stages = preset.stages.map((s) => s.stage);
  const sec = stages.indexOf('security');
  const lead = stages.indexOf('techlead');
  assert.ok(sec !== -1 && lead !== -1);
  assert.ok(sec < lead, `보안 담당이 팀장 뒤에 있으면 판정에 반영되지 않는다: ${stages}`);

  const leadStage = preset.stages[lead];
  assert.ok(
    leadStage.consumes.includes('security-review'),
    `팀장이 보안 결과를 안 받는다: ${leadStage.consumes}`,
  );
});

test('평범한 작은 작업엔 보안 담당이 붙지 않는다 (토큰 낭비 방지)', () => {
  for (const p of ['오타 하나 고쳐줘', '버튼 색만 파란색으로 바꿔줘', '주석 한 줄 추가']) {
    assert.ok(!stagesOf(p).includes('security'), `불필요한 보안 세션: ${p}`);
  }
});

test('큰 작업은 문구와 무관하게 보안 담당이 붙는다 (표면이 넓어 눈으로 못 본다)', () => {
  const stages = stagesOf(
    '캘린더 웹사이트를 만들어줘. 일정을 추가하고 삭제하고 월별로 보고, 반복 일정도 되고, ' +
      '알림도 오고, 여러 사람이 같이 볼 수 있는 공유 기능까지 있으면 좋겠어. 전체 구조를 새로 잡아줘.',
  );
  assert.ok(stages.includes('security'), `큰 작업인데 보안 담당 없음: ${stages}`);
});

test('문구·간단히 같은 말이 있어도 기능을 더하면 아주 작은 일이 아니다 (M62)', () => {
  for (const p of [
    '버튼 문구를 바꾸고 저장 기능을 넣어줘',
    '간단히 검색 기능 하나 추가해줘',
    '안내 문구 고치고 삭제 버튼도 만들어줘',
    '간단히 내용이 저장되게 해줘',
    'rename the title and add a settings page',
  ]) {
    const plan = planTask(p);
    assert.equal(plan.size, 'medium', p);
    assert.ok(plan.preset.stages.some((s) => s.produces === 'review'), p);
  }
  for (const p of [
    '주석 추가해줘',
    '오타 고쳐줘',
    '주석 한 줄 추가',
    '버튼 문구를 바꿔줘',
    '저장 버튼 문구만 간단히 손봐줘',
    '화면에 안내 문구를 넣어줘',
    '기능 설명 주석 추가해줘',
    "버튼 문구를 '저장 기능 추가'로 바꿔줘",
    '검색 기능은 넣지 말고 문구만 바꿔줘',
    '오류 문구를 이해할 수 있게 바꿔줘',
  ]) {
    assert.equal(planTask(p).size, 'small', p);
  }
});

test('검색창·댓글창·입력창처럼 "…창"을 더하는 것도 기능 추가다 (M62)', () => {
  for (const p of [
    '헤더 문구 바꾸고 검색창 넣어줘',
    '제목 오타 고치고 댓글창도 추가해줘',
    '안내 문구 바꾸고 입력창 하나 만들어줘',
    '간단히 채팅 창 붙여줘',
    '색만 바꾸지 말고 로그인 창을 새로 넣어줘',
  ]) {
    const plan = planTask(p);
    assert.equal(plan.size, 'medium', p);
    assert.ok(plan.preset.stages.some((s) => s.produces === 'review'), p);
  }
  for (const p of [
    '검색창 문구 바꿔줘',
    '댓글창 오타 고쳐줘',
    '검색창 색만 바꿔줘',
    '검색창에 안내 문구를 넣어줘',
    '창고 페이지 오타 고쳐줘',
    '검색창은 넣지 말고 문구만 바꿔줘',
  ]) {
    assert.equal(planTask(p).size, 'small', p);
  }
});

test('기획 단계가 있는 팀에서는 팀장이 계획(수용 기준)을 받아 대조한다 (M62)', () => {
  const presets = [
    ...[
      '캘린더 웹사이트를 만들어줘',
      '캘린더 웹사이트를 만들어줘. 기존 일정 저장 구조도 전면 재설계해서.',
      '로그인 화면 레이아웃을 반응형으로 개선해줘. 모바일에서 깨지는 부분 수정. '.repeat(3),
      'pnpm build가 실패해. tsconfig 설정 문제인 것 같은데 고쳐줘. '.repeat(4),
    ].map((p) => planTask(p).preset),
    ...listPresets(),
  ];
  for (const preset of presets) {
    const lead = preset.stages.find((s) => s.produces === 'review');
    assert.ok(preset.stages.some((s) => s.produces === 'plan') && lead, preset.name);
    assert.ok(lead.consumes.includes('plan'), `${preset.name}: ${lead.consumes}`);
  }
});

test('planFirst: a small job gets a planner so the plan gate has something to stop after (M55-④)', () => {
  const prompt = '연습: 예상 확인용';
  assert.equal(planTask(prompt).size, 'small');
  assert.ok(!planTask(prompt).preset.stages.some((s) => s.produces === 'plan'));
  const withPlan = planTask(prompt, { planFirst: true });
  assert.equal(withPlan.size, 'medium');
  assert.equal(withPlan.preset.stages[0].produces, 'plan');
  // Bigger jobs already have a planner — the option leaves them alone.
  const big = '캘린더 웹사이트를 만들어줘. 일정 추가/삭제하고 월별로 볼 수 있게.';
  assert.deepEqual(planTask(big, { planFirst: true }).preset, planTask(big).preset);
});
