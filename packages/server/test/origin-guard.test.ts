import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestDb } from './helpers.js';

/**
 * The loopback guard proves a request came from this machine — which is
 * exactly what a page on some other site gets when the owner visits it and it
 * calls fetch('http://localhost:8787/...'). These cover the second gate.
 *
 * The dangerous shape is a POST with no body: by the CORS rules that is a
 * "simple request", so the browser sends it without a preflight and the server
 * executes it; only the response is withheld from the attacker. Firing
 * /cancel, /retry or /merge blind is enough to derail an overnight run or land
 * a PR on someone's default branch.
 */

const dir = useTestDb('aiteam-origin-');

const Fastify = (await import('fastify')).default;
const { registerOriginGuard, isLocalHostname } = await import('../src/http/origin-guard.js');

const app = Fastify();
registerOriginGuard(app);
app.get('/api/tasks', async () => ({ tasks: [] }));
app.post('/api/tasks/x/retry', async () => ({ retrying: true }));
await app.ready();

test('다른 사이트에서 온 요청은 거부한다 (본문 없는 POST = 프리플라이트 없이 실행되던 구멍)', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks/x/retry',
    headers: { host: 'localhost:8787', origin: 'https://evil.example' },
  });
  assert.equal(res.statusCode, 403);
});

test('대시보드 자신(aiteam.localhost)에서 온 요청은 통과한다', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks/x/retry',
    headers: { host: 'aiteam.localhost:8787', origin: 'http://aiteam.localhost:8787' },
  });
  assert.equal(res.statusCode, 200);
});

test('개발 중 Vite를 거친 요청은 통과한다 (프록시가 Host를 그대로 넘긴다)', async () => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/tasks',
    headers: { host: 'localhost:5173', origin: 'http://localhost:5173' },
  });
  assert.equal(res.statusCode, 200);
});

test('이 컴퓨터의 다른 포트(미리보기 중인 프로젝트 화면 등)에서 온 요청은 거부한다', async () => {
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:3000', 'null']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks/x/retry',
      headers: { host: 'localhost:8787', origin },
    });
    assert.equal(res.statusCode, 403, origin);
  }
});

test('Origin이 없는 요청은 막지 않는다 (curl·같은 출처 GET — 루프백 가드가 이미 담당)', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/tasks', headers: { host: 'localhost:8787' } });
  assert.equal(res.statusCode, 200);
});

test('Sec-Fetch: 다른 사이트의 <img>·<script> 같은 하위 요청은 Origin이 없어도 거부한다', async () => {
  const cases: Array<Record<string, string>> = [
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' },
  ];
  for (const fetchHeaders of cases) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { host: 'localhost:8787', ...fetchHeaders },
    });
    assert.equal(res.statusCode, 403, JSON.stringify(fetchHeaders));
  }
});

test('Sec-Fetch: 주소창·링크 이동(navigate), 같은 출처, 헤더 없음(curl)은 통과한다', async () => {
  const cases: Array<Record<string, string>> = [
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' },
    {},
  ];
  for (const fetchHeaders of cases) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { host: 'localhost:8787', ...fetchHeaders },
    });
    assert.equal(res.statusCode, 200, JSON.stringify(fetchHeaders));
  }
});

test('DNS 리바인딩: 127.0.0.1로 재지정된 공격자 도메인은 Host에서 걸린다', async () => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/tasks',
    headers: { host: 'attacker.example:8787' },
  });
  assert.equal(res.statusCode, 403);
});

test('로컬 호스트명 판별', () => {
  for (const ok of ['localhost', 'aiteam.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) {
    assert.ok(isLocalHostname(ok), `${ok}는 로컬로 인정돼야 한다`);
  }
  for (const bad of ['evil.com', 'localhost.evil.com', '192.168.0.5', '10.0.0.1', 'notlocalhost']) {
    assert.ok(!isLocalHostname(bad), `${bad}는 로컬이 아니다`);
  }
});

test('정리', async () => {
  await app.close();
});
