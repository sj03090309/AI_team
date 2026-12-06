import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Schedule } from '@aiteam/shared';
import {
  draftHint,
  draftRule,
  momentLabel,
  nextRunLabel,
  ruleLabel,
  scheduleName,
  scheduledNotice,
} from '../src/components/schedules/scheduleModel';
import { createDemoEngine } from '../src/demo/engine';
import { createDemoFetch } from '../src/demo/network';

/** 2026-12-09 (수) 15:00, local time. */
const NOW = new Date(2026, 11, 9, 15, 0);
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m);

describe('scheduleModel: 말로 읽히는 시각 (M56-⑧)', () => {
  test('규칙: 매일 / 매주 요일 / 한 번', () => {
    assert.equal(ruleLabel({ repeat: 'daily', timeOfDay: '02:00' }), '매일 02:00');
    assert.equal(ruleLabel({ repeat: 'weekly', timeOfDay: '09:00', weekday: 1 }), '매주 월 09:00');
    assert.equal(ruleLabel({ repeat: 'once', timeOfDay: '23:00' }), '한 번 23:00');
  });

  test('오늘 · 내일 · 모레 · 어제, 그 너머는 날짜와 요일', () => {
    assert.equal(momentLabel(at(9, 23), NOW), '오늘 23:00');
    assert.equal(momentLabel(at(10, 2), NOW), '내일 02:00');
    assert.equal(momentLabel(at(11, 2, 5), NOW), '모레 02:05');
    assert.equal(momentLabel(at(8, 2), NOW), '어제 02:00');
    assert.equal(momentLabel(at(14, 9), NOW), '12월 14일 (월) 09:00');
    assert.equal(momentLabel(new Date(2027, 0, 4, 9), NOW), '2027년 1월 4일 (월) 09:00');
    assert.equal(momentLabel(at(10, 2).toISOString(), NOW), '내일 02:00', 'ISO 문자열도 받는다');
  });

  test('다음 실행: 켜짐 / 꺼둠 / 끝난 한 번', () => {
    const base = { repeat: 'daily' as const, lastRunAt: null };
    assert.equal(nextRunLabel({ ...base, enabled: true, nextRunAt: at(10, 2).toISOString() }, NOW), '다음: 내일 02:00');
    assert.equal(nextRunLabel({ ...base, enabled: false, nextRunAt: null }, NOW), '꺼둠');
    assert.equal(
      nextRunLabel({ repeat: 'once', enabled: false, nextRunAt: null, lastRunAt: at(9, 2).toISOString() }, NOW),
      '끝났어요',
    );
  });

  test('작성 칸: 지금이면 아무 말도 없고, 예약이면 처음 도는 시각을 말한다', () => {
    assert.equal(draftHint({ when: 'now', time: '02:00', weekday: 1 }, NOW), null);
    assert.equal(draftHint({ when: 'daily', time: '02:00', weekday: 1 }, NOW), '매일 02:00에 맡겨요 — 처음은 내일 02:00.');
    assert.equal(draftHint({ when: 'once', time: '23:00', weekday: 1 }, NOW), '오늘 23:00에 한 번 맡겨요.');
    assert.equal(draftHint({ when: 'weekly', time: '09:00', weekday: 1 }, NOW), '매주 월 09:00에 맡겨요 — 처음은 12월 14일 (월) 09:00.');
    assert.match(draftHint({ when: 'daily', time: '', weekday: 1 }, NOW) ?? '', /시각/);
  });

  test('draftRule: 요일은 매주일 때만, 지금·빈 시각은 null', () => {
    assert.deepEqual(draftRule({ when: 'weekly', time: '09:00', weekday: 3 }), { repeat: 'weekly', timeOfDay: '09:00', weekday: 3 });
    assert.deepEqual(draftRule({ when: 'daily', time: '09:00', weekday: 3 }), { repeat: 'daily', timeOfDay: '09:00', weekday: null });
    assert.equal(draftRule({ when: 'now', time: '09:00', weekday: 3 }), null);
    assert.equal(draftRule({ when: 'once', time: '', weekday: 3 }), null);
  });

  test('예약 직후 안내 문장과 이름', () => {
    assert.equal(
      scheduledNotice({ repeat: 'daily', timeOfDay: '02:00', weekday: null, nextRunAt: at(10, 2).toISOString() }, NOW),
      '예약했어요 — 매일 02:00에 맡길게요 (처음은 내일 02:00). 더 보기의 ‘예약’에서 끄거나 지울 수 있어요.',
    );
    assert.match(scheduledNotice({ repeat: 'once', timeOfDay: '23:00', weekday: null, nextRunAt: at(9, 23).toISOString() }, NOW), /오늘 23:00에 맡길게요/);
    assert.equal(scheduleName({ title: null, prompt: '첫 줄\n둘째 줄' }), '첫 줄');
    assert.equal(scheduleName({ title: '  이름  ', prompt: 'x' }), '이름');
    assert.equal(scheduleName({ title: null, prompt: 'a'.repeat(80) }, 10), `${'a'.repeat(9)}…`);
  });
});

describe('demo: 예약 (M56-⑧)', () => {
  const BASE = new URL('http://demo.test/');
  function setup() {
    const engine = createDemoEngine({ now: () => NOW.getTime(), autoLoop: false, emitDelayMs: 0 });
    const f = createDemoFetch(engine, { base: BASE });
    return async (method: string, path: string, body?: unknown) => {
      const res = await f(`${BASE.origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
  }

  test('예시 예약 두 개가 보이고, 만들고·끄고·지금 실행·지우기가 된다', async () => {
    const call = setup();
    const list = await call('GET', '/api/schedules');
    assert.equal(list.status, 200);
    const seeded = list.body.schedules as Schedule[];
    assert.equal(seeded.length, 2);
    assert.ok(seeded.every((s) => s.enabled && s.nextRunAt));

    const made = await call('POST', '/api/schedules', {
      prompt: '오늘 밤 정리',
      workspacePath: '/demo/blog',
      repeat: 'once',
      timeOfDay: '23:00',
    });
    assert.equal(made.status, 201);
    assert.equal(momentLabel(made.body.nextRunAt, NOW), '오늘 23:00');

    const bad = await call('POST', '/api/schedules', { prompt: 'x', workspacePath: '/demo/blog', repeat: 'weekly', timeOfDay: '09:00' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /요일/);

    const off = await call('PATCH', `/api/schedules/${made.body.id}`, { enabled: false });
    assert.equal(off.body.enabled, false);
    assert.equal(off.body.nextRunAt, null);

    const before = (await call('GET', '/api/tasks')).body.tasks.length;
    const ran = await call('POST', `/api/schedules/${seeded[0].id}/run-now`);
    assert.equal(ran.status, 201);
    assert.equal(ran.body.schedule.lastTaskId, ran.body.task.id);
    assert.equal((await call('GET', '/api/tasks')).body.tasks.length, before + 1);

    assert.equal((await call('DELETE', `/api/schedules/${made.body.id}`)).status, 200);
    assert.equal((await call('DELETE', `/api/schedules/${made.body.id}`)).status, 404);
    assert.equal((await call('GET', '/api/schedules')).body.schedules.length, 2);
  });
});
