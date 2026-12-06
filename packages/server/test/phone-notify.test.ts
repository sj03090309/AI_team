import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M56-⑪ 휴대폰 알림(ntfy). 진짜 네트워크는 쓰지 않는다: globalThis.fetch를
 * 가짜로 바꿔 서버가 ntfy에 보내려던 요청을 그대로 받아 적는다.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-phone-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
delete process.env.AITEAM_PHONE_NOTIFY;
delete process.env.AITEAM_ALLOW_LAN;

interface Sent {
  url: string;
  body: Record<string, any>;
  contentType: string;
}
const sent: Sent[] = [];
let fetchMode: 'ok' | 'http-500' | 'throw' = 'ok';
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  sent.push({
    url: String(input),
    body: JSON.parse(String(init?.body)),
    contentType: new Headers(init?.headers).get('content-type') ?? '',
  });
  if (fetchMode === 'throw') throw new TypeError('fetch failed');
  return new Response('{}', { status: fetchMode === 'http-500' ? 500 : 200 });
}) as typeof fetch;

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-phone-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { registerLoopbackGuard } = await import('../src/http/loopback.js');
const { registerOriginGuard } = await import('../src/http/origin-guard.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { getTask, insertTask, updateTask } = await import('../src/db/tasks.js');
const { createPhoneActionToken, savePhoneNotifySettings } = await import('../src/db/phone-notify.js');
const { buildNtfyMessage, notifyPhone, publishNtfy } = await import('../src/notify/phone.js');
const { DEFAULT_PHONE_NOTIFY_SETTINGS, generatePhoneTopic, isValidPhoneTopic } = await import('@aiteam/shared');

// The real guards in front, as in index.ts — the action endpoint must get
// through them from the LAN, and nothing else may.
const app = Fastify();
registerLoopbackGuard(app);
registerOriginGuard(app);
registerHttpRoutes(app);
await app.ready();

after(() => stopSchedulerForTests());
beforeEach(() => {
  sent.length = 0;
  fetchMode = 'ok';
  delete process.env.AITEAM_PHONE_NOTIFY;
});

const TOPIC = 'aiteam-test-topic-123';
const DASH = 'http://192.168.0.10:8787';
const on = (over: Partial<typeof DEFAULT_PHONE_NOTIFY_SETTINGS> = {}) => ({
  ...DEFAULT_PHONE_NOTIFY_SETTINGS,
  enabled: true,
  serverUrl: 'http://127.0.0.1:9/ntfy',
  topic: TOPIC,
  dashboardUrl: DASH,
  ...over,
});

/** The phone: a request from another device on the Wi-Fi, to the Mac's LAN address. */
const fromPhone = (url: string) =>
  app.inject({ method: 'POST', url, remoteAddress: '192.168.0.20', headers: { host: '192.168.0.10:8787' } });

async function waitFor(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(25);
  }
  assert.fail(`시간 안에 안 됨: ${what}`);
}

test('주제 검사와 무작위 주제', () => {
  assert.equal(isValidPhoneTopic('short'), false);
  assert.equal(isValidPhoneTopic('has space here'), false);
  assert.equal(isValidPhoneTopic('한글주제는안돼요요'), false);
  assert.equal(isValidPhoneTopic('aiteam_ok-123'), true);
  assert.equal(isValidPhoneTopic('x'.repeat(65)), false);
  const topic = generatePhoneTopic((n) => new Uint8Array(n).fill(7));
  assert.match(topic, /^aiteam-[a-z2-9]{16}$/);
  assert.equal(isValidPhoneTopic(topic), true);
});

test('메시지 만들기: 대시보드 주소가 없으면 링크도 버튼도 없다', () => {
  let minted = 0;
  const mint = () => (minted++, 'T'.repeat(43));
  const plain = buildNtfyMessage(on({ dashboardUrl: '' }), { event: 'plan-approval', title: '로그인 화면', message: '계획이 나왔어요', taskId: 't1' }, mint);
  assert.equal(plain.click, undefined);
  assert.equal(plain.actions, undefined);
  assert.equal(minted, 0, '버튼이 없으면 토큰도 만들지 않는다');

  const done = buildNtfyMessage(on(), { event: 'done', title: '로그인 화면', message: '다 끝냈어요 ✅', taskId: 't1' }, mint);
  assert.equal(done.click, DASH);
  assert.equal(done.actions, undefined, '다 끝난 일에는 버튼이 없다');
  assert.equal(minted, 0);

  const plan = buildNtfyMessage(on(), { event: 'plan-approval', title: '로그인 화면', message: '계획이 나왔어요', taskId: 't1' }, mint);
  assert.deepEqual(plan.actions, [
    { action: 'http', label: '계획 승인', url: `${DASH}/api/phone/act/${'T'.repeat(43)}`, method: 'POST', clear: true },
  ]);
  const failed = buildNtfyMessage(on(), { event: 'failed', title: 'x', message: 'y', taskId: 't1' }, mint);
  assert.equal(failed.actions?.[0].label, '다시 시도');
  const auth = buildNtfyMessage(on(), { event: 'auth-problem', title: 'x', message: 'y' }, mint);
  assert.equal(auth.actions, undefined);
  assert.equal(auth.priority, 5);
});

test('notifyPhone: 꺼져 있거나 고르지 않은 알림, AITEAM_PHONE_NOTIFY=0이면 아무것도 보내지 않는다', async () => {
  savePhoneNotifySettings({ ...on(), enabled: false });
  await notifyPhone({ event: 'done', title: '제목', message: '내용' });
  savePhoneNotifySettings(on({ events: ['failed'] }));
  await notifyPhone({ event: 'done', title: '제목', message: '내용' });
  savePhoneNotifySettings(on());
  process.env.AITEAM_PHONE_NOTIFY = '0';
  await notifyPhone({ event: 'done', title: '제목', message: '내용' });
  assert.equal(sent.length, 0);
});

test('notifyPhone: ntfy JSON으로 보내고, 한글이 그대로 간다', async () => {
  savePhoneNotifySettings(on());
  await notifyPhone({ event: 'done', title: '주문 내역 CSV 내보내기', message: '일을 다 끝냈어요 ✅', taskId: 'x' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'http://127.0.0.1:9/ntfy');
  assert.match(sent[0].contentType, /application\/json/);
  assert.equal(sent[0].body.topic, TOPIC);
  assert.equal(sent[0].body.title, '주문 내역 CSV 내보내기');
  assert.equal(sent[0].body.message, '일을 다 끝냈어요 ✅');
  assert.deepEqual(sent[0].body.tags, ['white_check_mark']);
});

test('보내기 실패는 호출한 쪽으로 던지지 않는다', async () => {
  savePhoneNotifySettings(on());
  fetchMode = 'throw';
  await notifyPhone({ event: 'failed', title: 'a', message: 'b' });
  fetchMode = 'http-500';
  await notifyPhone({ event: 'failed', title: 'a', message: 'b' });
  assert.equal(sent.length, 2);

  const slow = (async (_url: unknown, init?: RequestInit) => {
    await new Promise((_, reject) => {
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      init?.signal?.addEventListener('abort', () => reject(err));
      setTimeout(() => reject(err), 10);
    });
  }) as unknown as typeof fetch;
  const r = await publishNtfy('http://127.0.0.1:9', buildNtfyMessage(on(), { event: 'done', title: 'a', message: 'b' }, () => ''), slow);
  assert.equal(r.ok, false);
  assert.match(r.message, /초 안에 답하지 않았어요/);
});

test('설정: 읽기·저장·검사', async () => {
  savePhoneNotifySettings({ ...DEFAULT_PHONE_NOTIFY_SETTINGS });
  const get = await app.inject({ method: 'GET', url: '/api/phone-notify' });
  assert.equal(get.statusCode, 200);
  const body = get.json();
  assert.deepEqual(Object.keys(body).sort(), ['lanOpen', 'sendingDisabled', 'settings', 'suggestedDashboardUrls']);
  assert.equal(body.settings.enabled, false);
  assert.equal(body.settings.serverUrl, 'https://ntfy.sh');

  const bad = await app.inject({ method: 'PUT', url: '/api/phone-notify', payload: { ...on(), topic: 'bad topic!' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /8~64자/);

  const noTopic = await app.inject({ method: 'PUT', url: '/api/phone-notify', payload: { ...on(), topic: '' } });
  assert.equal(noTopic.statusCode, 400);

  const badUrl = await app.inject({ method: 'PUT', url: '/api/phone-notify', payload: { ...on(), serverUrl: 'ftp://x' } });
  assert.equal(badUrl.statusCode, 400);

  const put = await app.inject({
    method: 'PUT',
    url: '/api/phone-notify',
    payload: { ...on(), serverUrl: 'https://ntfy.example.com/', dashboardUrl: ' http://100.64.1.2:8787/ ', events: ['failed', 'done', 'failed'] },
  });
  assert.equal(put.statusCode, 200, put.body);
  const saved = (await app.inject({ method: 'GET', url: '/api/phone-notify' })).json().settings;
  assert.equal(saved.serverUrl, 'https://ntfy.example.com');
  assert.equal(saved.dashboardUrl, 'http://100.64.1.2:8787');
  assert.deepEqual(saved.events, ['done', 'failed']);
});

test('시험 알림: 저장된 설정으로 보내고 결과를 말한다', async () => {
  savePhoneNotifySettings(on({ enabled: false }));
  const res = await app.inject({ method: 'POST', url: '/api/phone-notify/test' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true, '켜기 전에도 시험해 볼 수 있다');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.topic, TOPIC);

  fetchMode = 'http-500';
  assert.equal((await app.inject({ method: 'POST', url: '/api/phone-notify/test' })).json().ok, false);

  process.env.AITEAM_PHONE_NOTIFY = '0';
  const off = (await app.inject({ method: 'POST', url: '/api/phone-notify/test' })).json();
  assert.equal(off.ok, false);
  assert.match(off.message, /AITEAM_PHONE_NOTIFY=0/);
  assert.equal(sent.length, 2);
});

test('휴대폰에서는 버튼 주소만 들어올 수 있다', async () => {
  assert.equal((await fromPhone('/api/phone-notify/test')).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/phone-notify', remoteAddress: '192.168.0.20' })).statusCode, 403);
  const t = (await fromPhone(`/api/phone/act/${'A'.repeat(43)}`));
  assert.equal(t.statusCode, 404, '모르는 토큰은 가드는 지나도 아무것도 못 한다');
  assert.equal((await fromPhone('/api/phone/act/short')).statusCode, 403, '토큰 모양이 아니면 가드에서 막힌다');
});

test('계획 승인 알림 → 휴대폰 버튼 → 작업 재개, 같은 버튼은 두 번 안 된다', async () => {
  savePhoneNotifySettings(on());
  const ws = initWorkspace();
  const created = await app.inject({
    method: 'POST',
    url: '/api/tasks',
    payload: { prompt: '휴대폰 승인 시험', workspacePath: ws, preset: 'build-fix', planFirst: true },
  });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id as string;

  startScheduler();
  await waitFor(() => getTask(id)?.holdReason === 'plan-approval', '계획 확인 대기');
  await waitFor(() => sent.some((s) => s.body.tags?.includes('memo')), '계획 승인 알림');
  stopSchedulerForTests();

  const push = sent.find((s) => s.body.tags?.includes('memo'))!;
  assert.equal(push.body.title, '휴대폰 승인 시험');
  assert.equal(push.body.click, DASH);
  const action = push.body.actions[0];
  assert.equal(action.label, '계획 승인');
  assert.equal(action.method, 'POST');
  const path = new URL(action.url).pathname;
  assert.match(path, /^\/api\/phone\/act\/[A-Za-z0-9_-]{43}$/);

  const res = await fromPhone(path);
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /승인했어요/);
  assert.equal(getTask(id)!.holdReason, null, '승인되어 보류가 풀렸다');
  assert.equal(getTask(id)!.status, 'paused', '스케줄러가 이어서 집어 갈 상태');

  const replay = await fromPhone(path);
  assert.equal(replay.statusCode, 410);
  assert.match(replay.body, /이미 누른 버튼/);
});

test('다시 시도 버튼: 상태를 확인하고, 기한이 지나면 안 된다', async () => {
  const ws = initWorkspace();
  const task = insertTask({ id: 'phone-retry-1', prompt: '실패한 일', preset: 'build-fix', workspacePath: ws });

  // Still pending: a retry button for it must not do anything.
  const early = createPhoneActionToken(task.id, 'retry');
  const r1 = await fromPhone(`/api/phone/act/${early}`);
  assert.equal(r1.statusCode, 409);
  assert.equal(getTask(task.id)!.status, 'pending');

  updateTask(task.id, { status: 'failed' });
  const expired = createPhoneActionToken(task.id, 'retry', Date.now() - 25 * 60 * 60 * 1000);
  const r2 = await fromPhone(`/api/phone/act/${expired}`);
  assert.equal(r2.statusCode, 410);
  assert.match(r2.body, /기한/);
  assert.equal(getTask(task.id)!.status, 'failed');

  const good = createPhoneActionToken(task.id, 'retry');
  const r3 = await fromPhone(`/api/phone/act/${good}`);
  assert.equal(r3.statusCode, 200, r3.body);
  assert.equal(getTask(task.id)!.status, 'paused');

  // An approve token for a task that is not waiting on a plan.
  const wrong = createPhoneActionToken(task.id, 'approve-plan');
  assert.equal((await fromPhone(`/api/phone/act/${wrong}`)).statusCode, 409);
});
