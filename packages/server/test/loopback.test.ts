import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLoopbackAddress } from '../src/http/loopback.js';

test('이 컴퓨터에서 온 요청은 통과', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.53']) {
    assert.equal(isLoopbackAddress(ip), true, ip);
  }
});

test('LAN·외부 주소는 차단 — 작업 큐는 코드 실행 권한이다', () => {
  for (const ip of ['192.168.45.18', '10.0.0.5', '172.16.0.1', '::ffff:192.168.1.2', '203.0.113.7', 'fe80::1']) {
    assert.equal(isLoopbackAddress(ip), false, ip);
  }
});

test('주소가 없으면 차단한다 (fail closed)', () => {
  assert.equal(isLoopbackAddress(undefined), false);
  assert.equal(isLoopbackAddress(''), false);
});

test('127.x를 흉내낸 문자열은 통과하지 않는다', () => {
  for (const ip of ['1127.0.0.1', '192.168.127.1', 'evil.127.0.0.1.example.com']) {
    assert.equal(isLoopbackAddress(ip), false, ip);
  }
});
