import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defaultUsageYieldSettings, type QuotaState, type UsageYieldSettings } from '@aiteam/shared';
import { claudeUsage, usageLineOf } from '../src/components/shell/nav/usageModel';
import {
  canAddRange,
  daysLabel,
  hasYieldErrors,
  isOvernight,
  newRange,
  rangeLabel,
  sameYieldSettings,
  toggleDay,
  yieldBadge,
  yieldFormErrors,
  yieldSummary,
} from '../src/components/shell/nav/usageYieldModel';
import { createDemoEngine } from '../src/demo/engine';
import { createDemoFetch } from '../src/demo/network';

/** M59 사용량 양보: the usage card's new lines and the 내 몫 남기기 panel. */

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const at = (minutesFromNow: number) => new Date(NOW + minutesFromNow * 60_000).toISOString();

const quota = (over: Partial<QuotaState> = {}): QuotaState => ({
  windowTokensUsed: 0,
  windowStartedAt: null,
  windowResetAt: null,
  sleeping: false,
  sleepUntil: null,
  lastRateLimitAt: null,
  activeTaskId: null,
  activeRunId: null,
  consecutiveFailures: 0,
  updatedAt: at(0),
  ...over,
});

const reading = (pct: number, resetsIn: number, windowType: 'five_hour' | 'seven_day' | null = 'five_hour') => ({
  utilizationPct: pct,
  windowType,
  resetsAt: at(resetsIn),
  seenAt: at(-1),
});

describe('사용량 카드: Claude가 알려 준 퍼센트', () => {
  test('값이 있을 때만, 창 종류에 맞는 말로', () => {
    assert.equal(usageLineOf(quota(), NOW), null);
    assert.equal(usageLineOf(quota({ usageReading: null }), NOW), null);
    assert.equal(usageLineOf(quota({ usageReading: reading(61.6, 90) }), NOW), '이번 5시간 창 62% 사용');
    assert.equal(usageLineOf(quota({ usageReading: reading(40, 3000, 'seven_day') }), NOW), '이번 주 한도 40% 사용');
    assert.equal(usageLineOf(quota({ usageReading: reading(40, 60, null) }), NOW), '이번 사용 창 40% 사용');
  });

  test('창이 이미 다시 채워졌으면 옛 퍼센트는 보여주지 않는다', () => {
    assert.equal(usageLineOf(quota({ usageReading: reading(95, -1) }), NOW), null);
  });

  test('평소 카드에도 줄이 붙고, 막대(시간)는 그대로다', () => {
    const u = claudeUsage(quota({ windowStartedAt: at(-170), windowResetAt: at(130), usageReading: reading(62, 130) }), true, NOW);
    assert.equal(u.kind, 'window');
    assert.equal(u.text, '2시간 10분 뒤 다시 채워져요');
    assert.equal(u.usageLine, '이번 5시간 창 62% 사용');
    assert.ok(Math.abs(u.frac - 170 / 300) < 0.001);
    assert.match(u.title, /Claude가 알려 준 값/);
  });

  test('팀은 아직 안 썼어도 Claude가 5시간 창을 알려 주면 그 창의 시계를 보여준다', () => {
    const u = claudeUsage(quota({ usageReading: reading(72, 120) }), true, NOW);
    assert.equal(u.kind, 'window', '"아직 쓰지 않았어요"와 "72% 사용"이 같이 보이면 모순');
    assert.equal(u.text, '2시간 뒤 다시 채워져요');
    assert.ok(Math.abs(u.frac - 180 / 300) < 0.001);
    const weekly = claudeUsage(quota({ usageReading: reading(30, 3000, 'seven_day') }), true, NOW);
    assert.equal(weekly.kind, 'idle', '주간 한도는 5시간 시계가 아니다');
  });

  test('불러오기 전·실패 때는 줄이 없다', () => {
    assert.equal(claudeUsage(null, false, NOW).usageLine, null);
    assert.equal(claudeUsage(null, true, NOW).usageLine, null);
  });
});

describe('사용량 카드: 양보와 창 끝 보류', () => {
  test('양보 중: "내 몫 남겨두는 중 · HH:MM에 다시"', () => {
    const u = claudeUsage(
      quota({ usageReading: reading(70, 200), usageGate: { kind: 'yield', until: at(120) } }),
      true,
      NOW,
    );
    assert.equal(u.kind, 'yielding');
    assert.match(u.text, /^내 몫 남겨두는 중 · .+에 다시$/);
    assert.equal(u.usageLine, '이번 5시간 창 70% 사용');
  });

  test('창 끝 보류로 쉬는 중이면 "다 썼어요"가 아니라 큰 일만 미룬다고 말한다', () => {
    const u = claudeUsage(
      quota({ sleeping: true, sleepUntil: at(40), usageReading: reading(92, 40), usageGate: { kind: 'window-end', until: at(40) } }),
      true,
      NOW,
    );
    assert.equal(u.kind, 'sleeping');
    assert.match(u.text, /^거의 다 써서 큰 일은 .+에 시작해요$/);
    assert.doesNotMatch(u.text, /다 썼어요/);
  });

  test('이미 지난 관문 시각은 무시하고 평소대로 보인다', () => {
    const u = claudeUsage(quota({ usageGate: { kind: 'yield', until: at(-1) } }), true, NOW);
    assert.equal(u.kind, 'idle');
  });

  test('평범한 한도 잠은 예전 그대로', () => {
    const u = claudeUsage(quota({ sleeping: true, sleepUntil: at(90) }), true, NOW);
    assert.match(u.text, /^사용량을 다 썼어요 · .+에 다시 시작해요$/);
  });
});

describe('내 몫 남기기 패널', () => {
  const form = (over: Partial<UsageYieldSettings> = {}): UsageYieldSettings => ({ ...defaultUsageYieldSettings(), ...over });

  test('요일·시간대를 쉬운 말로', () => {
    assert.equal(daysLabel([1, 2, 3, 4, 5]), '평일');
    assert.equal(daysLabel([0, 6]), '주말');
    assert.equal(daysLabel([0, 1, 2, 3, 4, 5, 6]), '매일');
    assert.equal(daysLabel([5, 1, 3]), '월·수·금');
    assert.equal(daysLabel([0, 1]), '월·일', '월요일부터');
    assert.equal(rangeLabel({ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }), '평일 09:00–18:00');
    assert.equal(rangeLabel({ days: [5], start: '22:00', end: '02:00' }), '금 22:00–다음 날 02:00');
    assert.ok(isOvernight({ start: '22:00', end: '02:00' }));
    assert.ok(!isOvernight({ start: '09:00', end: '18:00' }));
  });

  test('카드 버튼 옆 짧은 상태와 툴팁 요약', () => {
    assert.equal(yieldBadge(null), '');
    assert.equal(yieldBadge(form()), '꺼짐');
    assert.equal(yieldBadge(form({ enabled: true, thresholdPct: 70 })), '켜짐 · 70%');
    assert.equal(yieldSummary(null), '');
    assert.equal(yieldSummary(form()), '꺼짐', '기본은 꺼짐');
    assert.equal(yieldSummary(form({ enabled: true })), '평일 09:00–18:00 · 60%부터');
  });

  test('요일 켜고 끄기는 정렬된 채로', () => {
    assert.deepEqual(toggleDay([1, 5], 3), [1, 3, 5]);
    assert.deepEqual(toggleDay([1, 3, 5], 3), [1, 5]);
  });

  test('입력 검사', () => {
    assert.ok(!hasYieldErrors(yieldFormErrors(form())));
    assert.ok(!hasYieldErrors(yieldFormErrors(form({ ranges: [] }))), '꺼져 있으면 시간대가 없어도 된다');
    assert.ok(yieldFormErrors(form({ enabled: true, ranges: [] })).ranges);
    assert.ok(yieldFormErrors(form({ ranges: [{ days: [], start: '09:00', end: '18:00' }] })).range[0]);
    assert.ok(yieldFormErrors(form({ ranges: [{ days: [1], start: '', end: '18:00' }] })).range[0], '시각을 지운 칸');
    assert.ok(yieldFormErrors(form({ ranges: [{ days: [1], start: '10:00', end: '10:00' }] })).range[0]);
    assert.equal(yieldFormErrors(form({ ranges: [{ days: [5], start: '22:00', end: '02:00' }] })).range[0], undefined, '자정 넘는 시간대는 된다');
  });

  test('바뀐 게 있는지 (요일 순서는 상관없음), 시간대는 여섯 개까지', () => {
    assert.ok(sameYieldSettings(form(), form()));
    assert.ok(sameYieldSettings(form({ ranges: [{ days: [5, 1], start: '09:00', end: '18:00' }] }), form({ ranges: [{ days: [1, 5], start: '09:00', end: '18:00' }] })));
    assert.ok(!sameYieldSettings(form(), form({ thresholdPct: 70 })));
    assert.ok(canAddRange(form()));
    assert.ok(!canAddRange(form({ ranges: Array.from({ length: 6 }, newRange) })));
  });

  test('데모: 꺼진 기본값이 열리고, 저장이 네트워크 없이 된다', async () => {
    const engine = createDemoEngine({ now: () => Date.UTC(2026, 11, 6), autoLoop: false, emitDelayMs: 0 });
    const base = new URL('http://demo.test/');
    const f = createDemoFetch(engine, {
      base,
      passthrough: (() => {
        throw new Error('데모는 바깥으로 나가면 안 된다');
      }) as unknown as typeof fetch,
    });
    const get = await (await f(`${base.origin}/api/usage-yield`)).json();
    assert.equal(get.enabled, false);

    const bad = await f(`${base.origin}/api/usage-yield`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...get, enabled: true, ranges: [] }),
    });
    assert.equal(bad.status, 400);

    const put = await f(`${base.origin}/api/usage-yield`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...get, enabled: true, thresholdPct: 70 }),
    });
    assert.equal(put.status, 200);
    const again = await (await f(`${base.origin}/api/usage-yield`)).json();
    assert.equal(again.enabled, true);
    assert.equal(again.thresholdPct, 70);

    const q = await (await f(`${base.origin}/api/quota`)).json();
    assert.equal(q.usageReading.windowType, 'five_hour', '데모 사용량 카드에도 퍼센트 줄이 보인다');
  });
});
