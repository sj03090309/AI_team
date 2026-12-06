import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessWorkload, enforceModelPolicy } from '../src/router/index.js';

const MODELS = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
};

test('Fable은 어떤 티어로 들어와도 절대 실행되지 않는다', () => {
  const fabled = { ...MODELS, opus: 'claude-fable-5' };
  const r = enforceModelPolicy('opus', fabled);
  assert.equal(r.tier, 'sonnet');
  assert.equal(r.modelId, 'claude-sonnet-5-5');
  assert.ok(!/fable/i.test(r.modelId));

  // sonnet까지 Fable이면 실행 자체를 거부
  assert.throws(() => enforceModelPolicy('sonnet', { ...MODELS, sonnet: 'claude-fable-5' }));
});

test('haiku 티어는 sonnet으로 승격된다 (opus/sonnet만 사용)', () => {
  const r = enforceModelPolicy('haiku', MODELS);
  assert.equal(r.tier, 'sonnet');
  assert.equal(r.modelId, MODELS.sonnet);
});

test('opus/sonnet은 그대로 통과한다', () => {
  assert.equal(enforceModelPolicy('opus', MODELS).modelId, MODELS.opus);
  assert.equal(enforceModelPolicy('sonnet', MODELS).modelId, MODELS.sonnet);
});

test('작업량 판단: 아키텍처급 키워드 → heavy', () => {
  assert.equal(assessWorkload('인증 모듈 전체 리팩토링 해줘'), 'heavy');
  assert.equal(assessWorkload('DB 마이그레이션 스크립트 작성'), 'heavy');
  assert.equal(assessWorkload('Refactor the auth architecture'), 'heavy');
});

test('작업량 판단: 긴 요구사항/긴 명세 → heavy', () => {
  assert.equal(assessWorkload('a'.repeat(700)), 'heavy');
  assert.equal(assessWorkload('작은 수정', 3000), 'heavy');
});

test('작업량 판단: 일반 작업 → light (sonnet 유지)', () => {
  assert.equal(assessWorkload('버튼 색을 파란색으로 바꿔줘'), 'light');
  assert.equal(assessWorkload('slugify 함수 하나 만들어줘', 800), 'light');
});

test('작업량 판단 (M59): 파일·폴더 이름 속 단어는 무겁다는 신호가 아니다', () => {
  assert.equal(assessWorkload('migrations/001_init.sql 12행 오타 고쳐줘'), 'light');
  assert.equal(assessWorkload('`refactor-notes.md` 링크 하나 고쳐줘'), 'light');
  // The words themselves still count.
  assert.equal(assessWorkload('migrations/001_init.sql 을 새 구조로 마이그레이션해줘'), 'heavy');
});

test('작업량 판단 (M59): 이어서 작업은 새 요청만 본다 — 이전 맥락이 길어도 Sonnet, 정책은 그대로', () => {
  const request = '플러그인 연결해서 커밋해줘';
  const withContext = `## 이어서 하는 작업입니다\n${'이전 작업 설명 '.repeat(80)}\n\n## 이번에 추가로 해야 할 일\n${request}`;
  assert.equal(assessWorkload(withContext), 'heavy', '맥락까지 읽으면 길이만으로 Opus가 된다');
  assert.equal(assessWorkload(request), 'light');
  // Whatever the workload says, the tier still goes through the policy.
  const tier = assessWorkload(request) === 'heavy' ? 'opus' : 'sonnet';
  assert.equal(enforceModelPolicy(tier, MODELS).modelId, MODELS.sonnet);
});
