import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULT_PHONE_NOTIFY_SETTINGS, generatePhoneTopic, isValidPhoneTopic, type PhoneNotifySettings } from '@aiteam/shared';
import {
  dashboardSuggestions,
  phoneFormErrors,
  samePhoneSettings,
  subscribeHint,
  toggleEvent,
} from '../src/components/phoneNotifyModel';
import { createDemoEngine } from '../src/demo/engine';
import { createDemoFetch } from '../src/demo/network';

const form = (over: Partial<PhoneNotifySettings> = {}): PhoneNotifySettings => ({
  ...DEFAULT_PHONE_NOTIFY_SETTINGS,
  events: [...DEFAULT_PHONE_NOTIFY_SETTINGS.events],
  ...over,
});

describe('휴대폰 알림 패널 (M56-⑪)', () => {
  test('입력 검사', () => {
    assert.deepEqual(phoneFormErrors(form()), {}, '꺼져 있고 주제가 비어 있으면 문제 없음');
    assert.ok(phoneFormErrors(form({ enabled: true })).topic, '켜려면 주제가 필요');
    assert.ok(phoneFormErrors(form({ topic: 'short' })).topic);
    assert.ok(phoneFormErrors(form({ topic: '한글로된주제입니다' })).topic);
    assert.equal(phoneFormErrors(form({ topic: 'aiteam-abc12345', enabled: true })).topic, undefined);
    assert.ok(phoneFormErrors(form({ serverUrl: 'ntfy.sh' })).serverUrl);
    assert.ok(phoneFormErrors(form({ serverUrl: 'https://user:pw@ntfy.sh' })).serverUrl, '주소에 비밀번호를 넣지 않는다');
    assert.ok(phoneFormErrors(form({ dashboardUrl: '192.168.0.10:8787' })).dashboardUrl);
    assert.equal(phoneFormErrors(form({ dashboardUrl: 'http://192.168.0.10:8787/' })).dashboardUrl, undefined);
    assert.equal(phoneFormErrors(form({ dashboardUrl: 'http://[fd7a::1]:8787' })).dashboardUrl, undefined);
  });

  test('무작위 주제는 규칙에 맞고 매번 다르다', () => {
    const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
    const a = generatePhoneTopic(rnd);
    const b = generatePhoneTopic(rnd);
    assert.ok(isValidPhoneTopic(a));
    assert.notEqual(a, b);
  });

  test('알림 종류 켜고 끄기는 순서를 지킨다', () => {
    assert.deepEqual(toggleEvent(['failed'], 'done'), ['done', 'failed']);
    assert.deepEqual(toggleEvent(['done', 'failed'], 'done'), ['failed']);
  });

  test('저장될 모양으로 비교한다', () => {
    const saved = form({ topic: 'aiteam-abc12345', dashboardUrl: 'http://10.0.0.2:8787' });
    assert.ok(samePhoneSettings(saved, { ...saved, dashboardUrl: 'http://10.0.0.2:8787/', topic: ' aiteam-abc12345 ' }));
    assert.ok(!samePhoneSettings(saved, { ...saved, enabled: true }));
    assert.ok(samePhoneSettings(saved, { ...saved, events: [...saved.events].reverse() }));
  });

  test('구독 안내는 서버에 따라 달라진다', () => {
    assert.match(subscribeHint(form({ topic: 'aiteam-abc12345' })), /「aiteam-abc12345」/);
    assert.doesNotMatch(subscribeHint(form({ topic: 'aiteam-abc12345' })), /다른 서버/);
    assert.match(subscribeHint(form({ topic: 'aiteam-abc12345', serverUrl: 'https://ntfy.my.home/' })), /다른 서버 사용.*https:\/\/ntfy\.my\.home/);
  });

  test('이미 적은 주소는 추천에서 뺀다', () => {
    assert.deepEqual(dashboardSuggestions(['http://a:8787', 'http://b:8787'], 'http://a:8787/'), ['http://b:8787']);
  });

  test('데모: 꺼진 예시 설정이 열리고, 저장·시험이 네트워크 없이 된다', async () => {
    const engine = createDemoEngine({ now: () => Date.UTC(2026, 11, 6), autoLoop: false, emitDelayMs: 0 });
    const base = new URL('http://demo.test/');
    const f = createDemoFetch(engine, {
      base,
      passthrough: (() => {
        throw new Error('데모는 바깥으로 나가면 안 된다');
      }) as unknown as typeof fetch,
    });
    const get = await (await f(`${base.origin}/api/phone-notify`)).json();
    assert.equal(get.settings.enabled, false);
    assert.ok(isValidPhoneTopic(get.settings.topic));

    const bad = await f(`${base.origin}/api/phone-notify`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...get.settings, topic: 'x' }),
    });
    assert.equal(bad.status, 400);

    const put = await f(`${base.origin}/api/phone-notify`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...get.settings, enabled: true }),
    });
    assert.equal(put.status, 200);
    assert.equal((await (await f(`${base.origin}/api/phone-notify`)).json()).settings.enabled, true);

    const t = await (await f(`${base.origin}/api/phone-notify/test`, { method: 'POST' })).json();
    assert.equal(t.ok, true);
  });
});
