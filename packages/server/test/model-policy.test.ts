import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessWorkload, enforceModelPolicy } from '../src/router/index.js';

const MODELS = {
  haiku: 'claude-haiku-4-5',
  sonnet: 'claude-sonnet-4-6',
  opus: 'claude-opus-4-8',
};

test('Fable은 어떤 티어로 들어와도 절대 실행되지 않는다', () => {
  const fabled = { ...MODELS, opus: 'claude-fable-5' };
  const r = enforceModelPolicy('opus', fabled);
  assert.equal(r.tier, 'sonnet');
  assert.equal(r.modelId, 'claude-sonnet-4-6');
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
