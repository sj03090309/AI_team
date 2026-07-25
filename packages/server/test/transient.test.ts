import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientMessage } from '../src/engine/claude-agent.js';

test('실전에서 hard-fail 났던 연결 끊김 메시지를 잡는다', () => {
  // 실제 로그: 한도 sleep 후 재개 시 발생, hard-fail 됐던 케이스
  assert.equal(
    isTransientMessage('API Error: Connection closed mid-response. The response above may be incomplete.'),
    true,
  );
});

test('기존 네트워크 오류들도 계속 잡는다', () => {
  for (const m of [
    'fetch failed: ECONNRESET',
    'socket hang up',
    'ETIMEDOUT',
    'upstream connect error',
    'HTTP 503 Service Unavailable',
    'premature close',
    'Request timed out',
    'request timeout',
    'deadline exceeded',
  ]) {
    assert.equal(isTransientMessage(m), true, m);
  }
});

test('진짜 실패는 transient로 잘못 분류하지 않는다', () => {
  for (const m of [
    'Reached maximum number of turns',
    'API Error: 401 OAuth token is invalid',
    'TypeError: cannot read property x of undefined',
    'test assertion failed',
  ]) {
    assert.equal(isTransientMessage(m), false, m);
  }
});
