import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M59 사용량 양보: reading the plan usage out of Claude's rate-limit signal,
 * the owner's hours, the gate's decision, and the gate in a real pipeline run
 * (fake engine — no tokens).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-usage-gate-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';

const { yieldRangeEnd, defaultUsageYieldSettings, usageYieldSettingsSchema, usageReadingText } = await import('@aiteam/shared');
const gate = await import('../src/scheduler/usage-gate.js');
const { getUsageReading, saveUsageReading, getWindowEndHoldUntil, setWindowEndHoldUntil, updateQuotaState } = await import(
  '../src/db/quota.js'
);
const { saveUsageYieldSettings } = await import('../src/db/usage-yield.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { cancelRun } = await import('../src/engine/cancellation.js');
const { resolvePreset } = await import('../src/presets/index.js');

type Settings = ReturnType<typeof defaultUsageYieldSettings>;

// 2026-12-07 is a Monday, 12-11 a Friday, 12-12 a Saturday (local time).
const mon = (h: number, m = 0) => new Date(2026, 11, 7, h, m);
const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m);
const weekdays9to6: Settings = { enabled: true, thresholdPct: 60, ranges: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }] };
const reading = (pct: number, resetsAt: Date, windowType: 'five_hour' | 'seven_day' | null = 'five_hour') => ({
  utilizationPct: pct,
  windowType,
  resetsAt: resetsAt.toISOString(),
  seenAt: new Date(resetsAt.getTime() - 60 * 60_000).toISOString(),
});

describe('내 시간대 (yieldRangeEnd)', () => {
  const r = weekdays9to6.ranges;
  test('평일 낮이면 그날 18:00에 끝난다', () => {
    assert.equal(yieldRangeEnd(r, mon(10))?.getTime(), mon(18).getTime());
    assert.equal(yieldRangeEnd(r, mon(9))?.getTime(), mon(18).getTime(), '시작 시각은 포함');
  });
  test('시간대 밖이면 null', () => {
    assert.equal(yieldRangeEnd(r, mon(8, 59)), null);
    assert.equal(yieldRangeEnd(r, mon(18)), null, '끝 시각은 포함하지 않는다');
    assert.equal(yieldRangeEnd(r, at(12, 10)), null, '토요일은 고른 요일이 아니다');
  });
  test('자정을 넘는 시간대: 시작한 요일 기준으로 다음 날 새벽까지', () => {
    const night = [{ days: [5], start: '22:00', end: '02:00' }];
    assert.equal(yieldRangeEnd(night, at(11, 23))?.getTime(), at(12, 2).getTime(), '금요일 23시 → 토요일 02시');
    assert.equal(yieldRangeEnd(night, at(12, 1))?.getTime(), at(12, 2).getTime(), '토요일 01시도 금요일 밤 시간대');
    assert.equal(yieldRangeEnd(night, at(12, 23)), null, '토요일 밤은 고르지 않았다');
    assert.equal(yieldRangeEnd(night, at(11, 21, 59)), null);
  });
  test('붙어 있거나 겹치는 시간대는 하나로 이어진다', () => {
    const split = [
      { days: [1], start: '09:00', end: '12:00' },
      { days: [1], start: '12:00', end: '18:00' },
    ];
    assert.equal(yieldRangeEnd(split, mon(10))?.getTime(), mon(18).getTime());
    const overlap = [
      { days: [1], start: '09:00', end: '12:00' },
      { days: [1], start: '11:00', end: '14:00' },
    ];
    assert.equal(yieldRangeEnd(overlap, mon(10))?.getTime(), mon(14).getTime());
  });
  test('일주일 내내 덮어도 끝은 있다 (무한 대기 없음)', () => {
    const always = [
      { days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '12:00' },
      { days: [0, 1, 2, 3, 4, 5, 6], start: '12:00', end: '00:00' },
    ];
    const end = yieldRangeEnd(always, mon(10));
    assert.ok(end && end.getTime() > mon(10).getTime());
    assert.ok(end.getTime() - mon(10).getTime() <= 8 * 24 * 60 * 60_000);
  });
});

describe('설정 검사', () => {
  test('기본값은 꺼짐, 평일 09–18, 60%', () => {
    const d = defaultUsageYieldSettings();
    assert.equal(d.enabled, false);
    assert.equal(d.thresholdPct, 60);
    assert.deepEqual(d.ranges, [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' }]);
  });
  test('잘못된 값은 받지 않는다', () => {
    const ok = (v: unknown) => usageYieldSettingsSchema.safeParse(v).success;
    assert.ok(ok(weekdays9to6));
    assert.ok(!ok({ ...weekdays9to6, thresholdPct: 5 }));
    assert.ok(!ok({ ...weekdays9to6, thresholdPct: 100 }));
    assert.ok(!ok({ ...weekdays9to6, ranges: [{ days: [1], start: '9:00', end: '18:00' }] }));
    assert.ok(!ok({ ...weekdays9to6, ranges: [{ days: [1], start: '10:00', end: '10:00' }] }), '시작=끝');
    assert.ok(!ok({ ...weekdays9to6, ranges: [{ days: [], start: '09:00', end: '18:00' }] }), '요일 없음');
    assert.ok(!ok({ ...weekdays9to6, ranges: [] }), '켜려면 시간대가 필요');
    assert.ok(ok({ ...weekdays9to6, enabled: false, ranges: [] }), '꺼져 있으면 시간대가 없어도 된다');
    const parsed = usageYieldSettingsSchema.parse({ ...weekdays9to6, ranges: [{ days: [5, 1, 5], start: '22:00', end: '02:00' }] });
    assert.deepEqual(parsed.ranges[0].days, [1, 5], '요일은 정렬·중복 제거');
  });
});

describe('Claude 신호에서 사용량 읽기', () => {
  const NOW = Date.UTC(2026, 11, 7, 1, 0);
  const sec = (msFromNow: number) => Math.floor((NOW + msFromNow) / 1000);

  test('경고 전 평범한 신호에는 숫자가 없다 → 모름', () => {
    assert.equal(gate.readingFromRateLimitInfo({ status: 'allowed', resetsAt: sec(3_600_000), rateLimitType: 'five_hour' }, NOW), null);
  });
  test('맨 위 utilization은 0–1 비율 → 퍼센트로', () => {
    const r = gate.readingFromRateLimitInfo(
      { status: 'allowed_warning', utilization: 0.913, resetsAt: sec(3_600_000), rateLimitType: 'five_hour' },
      NOW,
    );
    assert.equal(r?.utilizationPct, 91.3);
    assert.equal(r?.windowType, 'five_hour');
    assert.equal(r?.resetsAt, new Date(sec(3_600_000) * 1000).toISOString());
    assert.equal(r?.seenAt, new Date(NOW).toISOString());
  });
  test('창별 값(unifiedWindows)이 있으면 5시간 창을 쓴다', () => {
    const r = gate.readingFromRateLimitInfo(
      {
        status: 'allowed_warning',
        utilization: 0.8,
        rateLimitType: 'seven_day',
        resetsAt: sec(3 * 86_400_000),
        unifiedWindows: {
          five_hour: { utilization: 0.42, resetsAt: sec(7_200_000) },
          seven_day: { utilization: 0.8, resetsAt: sec(3 * 86_400_000) },
        },
      },
      NOW,
    );
    assert.equal(r?.utilizationPct, 42);
    assert.equal(r?.windowType, 'five_hour');
  });
  test('5시간 창 값이 없으면 맨 위 값을 창 종류와 함께', () => {
    const r = gate.readingFromRateLimitInfo(
      { status: 'allowed_warning', utilization: 0.76, rateLimitType: 'seven_day', resetsAt: sec(86_400_000), unifiedWindows: {} },
      NOW,
    );
    assert.equal(r?.windowType, 'seven_day');
    assert.equal(usageReadingText(r!), '이번 주 한도 76% 사용');
  });
  test('추가 크레딧(overage)은 구독 창이 아니다 → 무시', () => {
    assert.equal(gate.readingFromRateLimitInfo({ status: 'allowed', utilization: 0.5, rateLimitType: 'overage', resetsAt: sec(60_000) }, NOW), null);
  });
  test('이미 퍼센트로 온 값, 밀리초 리셋 시각도 견딘다', () => {
    const r = gate.readingFromRateLimitInfo({ status: 'allowed_warning', utilization: 63, resetsAt: NOW + 3_600_000 }, NOW);
    assert.equal(r?.utilizationPct, 63);
    assert.equal(r?.windowType, null);
    assert.equal(r?.resetsAt, new Date(NOW + 3_600_000).toISOString());
  });
  test('이상한 값은 모름', () => {
    for (const bad of [null, undefined, 'x', 3, { utilization: 'a', resetsAt: 1 }, { utilization: 0.5 }, { utilization: -1, resetsAt: sec(1000) }]) {
      assert.equal(gate.readingFromRateLimitInfo(bad, NOW), null, JSON.stringify(bad));
    }
  });
});

describe('관문 판단 (decideUsageGate)', () => {
  const off = defaultUsageYieldSettings();
  const decide = (settings: Settings, r: ReturnType<typeof reading> | null, now: Date, stage?: { tier: string; implementation: boolean }) =>
    gate.decideUsageGate({ settings, reading: r, now, stage });

  test('사용량을 모르면 아무것도 안 한다', () => {
    assert.equal(decide(weekdays9to6, null, mon(10)).action, 'go');
    assert.equal(decide(weekdays9to6, null, mon(10), { tier: 'opus', implementation: true }).action, 'go');
  });
  test('리셋이 지난 옛 값은 모르는 것과 같다', () => {
    assert.equal(decide(weekdays9to6, reading(99, mon(9, 30)), mon(10), { tier: 'opus', implementation: true }).action, 'go');
  });
  test('내 시간대 + 기준 이상 → 양보, 리셋과 시간대 끝 중 먼저 오는 때까지', () => {
    const early = decide(weekdays9to6, reading(62, mon(13)), mon(10));
    assert.equal(early.action, 'yield');
    assert.equal(early.action === 'yield' && early.until.getTime(), mon(13).getTime(), '창이 13시에 다시 채워지면 그때 풀린다');
    const late = decide(weekdays9to6, reading(62, mon(19)), mon(10));
    assert.equal(late.action === 'yield' && late.until.getTime(), mon(18).getTime(), '시간대가 18시에 끝나면 그때 풀린다');
  });
  test('기준 미만, 꺼짐, 시간대 밖이면 양보하지 않는다', () => {
    assert.equal(decide(weekdays9to6, reading(59, mon(13)), mon(10)).action, 'go');
    assert.equal(decide({ ...weekdays9to6, enabled: false }, reading(80, mon(13)), mon(10)).action, 'go');
    assert.equal(decide(weekdays9to6, reading(80, at(12, 13)), at(12, 10)).action, 'go', '토요일');
  });
  test('창 끝: 90% 이상 + Opus 구현 단계 → 리셋 뒤로 (양보 설정과 무관)', () => {
    const d = decide(off, reading(92, mon(12)), mon(10), { tier: 'opus', implementation: true });
    assert.equal(d.action, 'window-end');
    assert.equal(d.action === 'window-end' && d.until.getTime(), mon(12).getTime());
    assert.equal(decide(weekdays9to6, reading(92, mon(12)), mon(10), { tier: 'opus', implementation: true }).action, 'window-end', '양보보다 먼저');
  });
  test('창 끝 보류는 Opus 구현 단계에만, 5시간 창에만', () => {
    assert.equal(decide(off, reading(95, mon(12)), mon(10), { tier: 'sonnet', implementation: true }).action, 'go');
    assert.equal(decide(off, reading(95, mon(12)), mon(10), { tier: 'opus', implementation: false }).action, 'go');
    assert.equal(decide(off, reading(89, mon(12)), mon(10), { tier: 'opus', implementation: true }).action, 'go');
    assert.equal(
      decide(off, reading(95, at(10, 10), 'seven_day'), mon(10), { tier: 'opus', implementation: true }).action,
      'go',
      '주간 한도는 며칠 뒤에야 풀리니 기다리지 않는다',
    );
    assert.equal(decide(off, reading(95, mon(12), null), mon(10), { tier: 'opus', implementation: true }).action, 'window-end', '종류를 몰라도 5시간 안에 풀리면 5시간 창');
    assert.equal(decide(off, reading(95, at(9, 10), null), mon(10), { tier: 'opus', implementation: true }).action, 'go');
  });
});

describe('저장과 화면용 값', () => {
  test('신호를 받으면 저장하고, 창이 다시 채워지면 화면에서 사라진다', () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    gate.noteRateLimitInfo({ status: 'allowed_warning', utilization: 0.5, rateLimitType: 'five_hour', resetsAt });
    assert.equal(getUsageReading()?.utilizationPct, 50);
    assert.equal(gate.currentUsageReading()?.windowType, 'five_hour');

    saveUsageReading({ ...getUsageReading()!, resetsAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal(gate.currentUsageReading(), null, '지난 창의 숫자는 보여주지 않는다');
    assert.ok(getUsageReading(), '저장된 값 자체는 남아 있다');
  });
  test('읽을 수 없는 신호는 저장된 값을 건드리지 않고, 던지지도 않는다', () => {
    const before = getUsageReading();
    assert.doesNotThrow(() => gate.noteRateLimitInfo({ status: 'allowed' }));
    assert.doesNotThrow(() => gate.noteRateLimitInfo(null));
    assert.deepEqual(getUsageReading(), before);
  });
  test('관문 상태: 양보 중이면 yield, 창 끝 보류로 잠들었으면 window-end, 평범한 한도면 null', () => {
    const now = new Date();
    saveUsageYieldSettings(coveringNow(now));
    saveUsageReading(reading(70, new Date(now.getTime() + 30 * 60_000)));
    assert.equal(gate.currentUsageGate(now)?.kind, 'yield');

    const wake = new Date(now.getTime() + 20 * 60_000).toISOString();
    updateQuotaState({ sleeping: true, sleepUntil: wake }, 'claude');
    assert.equal(gate.currentUsageGate(now), null, '창 끝 보류가 아닌 잠은 평범한 한도');
    setWindowEndHoldUntil(wake);
    assert.deepEqual(gate.currentUsageGate(now), { kind: 'window-end', until: wake });
    updateQuotaState({ sleeping: false, sleepUntil: null }, 'claude');
    saveUsageYieldSettings(defaultUsageYieldSettings());
    clearReading();
  });
});

/** Every day, from an hour before `now` to an hour after it. */
function coveringNow(now: Date): Settings {
  const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return {
    enabled: true,
    thresholdPct: 60,
    ranges: [{ days: [0, 1, 2, 3, 4, 5, 6], start: hhmm(new Date(now.getTime() - 60 * 60_000)), end: hhmm(new Date(now.getTime() + 60 * 60_000)) }],
  };
}

function clearReading(): void {
  saveUsageReading({ utilizationPct: 0, windowType: null, resetsAt: new Date(Date.now() - 1000).toISOString(), seenAt: new Date().toISOString() });
}

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-usage-gate-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

describe('파이프라인 안에서 (가짜 엔진)', () => {
  const preset = resolvePreset('build-fix')!;
  // "리팩터" makes the implementation stage (devops → diff) an Opus stage.
  const HEAVY = '로그인 모듈 리팩터';
  const LIGHT = '버튼 글자 고치기';

  test('창 끝: 90% 넘으면 Opus 구현 단계 앞에서 멈추고 리셋 시각을 넘긴다', async () => {
    const ws = initWorkspace();
    const resetsAt = new Date(Math.floor((Date.now() + 60 * 60_000) / 1000) * 1000);
    saveUsageReading(reading(92, resetsAt));
    const run = createRun({ task: HEAVY, preset, tokenBudget: 200_000 });
    const events: string[] = [];
    try {
      const result = await runPipeline({ runId: run.id, task: HEAVY, preset, workspacePath: ws, engine: 'claude', onEvent: (e) => events.push(e.type) });
      assert.equal(result.status, 'paused');
      assert.equal(result.resetsAt, resetsAt.getTime() / 1000, '스케줄러가 리셋까지 재우도록 리셋 시각을 넘긴다');
      assert.match(result.reason ?? '', /92% 사용/);
      assert.ok(existsSync(join(ws, 'pm.txt')), '기획(소넷, 구현 아님)은 그대로 돈다');
      assert.ok(!existsSync(join(ws, 'devops.txt')), '큰 구현 단계는 시작하지 않는다');
      const stored = getRun(run.id)!;
      assert.equal(stored.status, 'paused');
      assert.equal(stored.currentStage, 'devops', '재개하면 이 단계부터');
      assert.equal(getWindowEndHoldUntil(), resetsAt.toISOString());
      assert.ok(events.includes('run-halted'));
      assert.equal(events.filter((t) => t === 'stage-started').length, 1, 'devops는 시작 이벤트도 없다');
    } finally {
      clearReading();
    }
  });

  test('창 끝이라도 소넷 구현 단계는 그대로 간다', async () => {
    const ws = initWorkspace();
    saveUsageReading(reading(95, new Date(Date.now() + 60 * 60_000)));
    const run = createRun({ task: LIGHT, preset, tokenBudget: 200_000 });
    try {
      const result = await runPipeline({ runId: run.id, task: LIGHT, preset, workspacePath: ws, engine: 'claude', onEvent: () => {} });
      assert.notEqual(result.status, 'paused');
      assert.ok(existsSync(join(ws, 'devops.txt')));
    } finally {
      clearReading();
    }
  });

  test('양보: 단계 사이에서 기다렸다가 창이 다시 채워지면 이어서 한다', async () => {
    gate.setUsageGatePollMsForTests(50);
    const ws = initWorkspace();
    const now = new Date();
    saveUsageYieldSettings(coveringNow(now));
    saveUsageReading(reading(70, new Date(now.getTime() + 1500)));
    const run = createRun({ task: LIGHT, preset, tokenBudget: 200_000 });
    const started = Date.now();
    try {
      const pending = runPipeline({ runId: run.id, task: LIGHT, preset, workspacePath: ws, engine: 'claude', onEvent: () => {} });
      await sleep(500);
      assert.match(getRun(run.id)?.lastPauseReason ?? '', /내 몫 남겨두는 중 · \d\d:\d\d에 다시/);
      assert.ok(!existsSync(join(ws, 'pm.txt')), '기다리는 동안 첫 단계도 시작하지 않는다');
      assert.equal(getRun(run.id)?.status, 'running', '멈춘 게 아니라 기다리는 중');

      const result = await pending;
      assert.equal(result.status, 'completed');
      assert.ok(Date.now() - started >= 1200, '리셋 전에는 시작하지 않았다');
      assert.equal(getRun(run.id)?.lastPauseReason, null, '다시 시작하면 기다림 문구를 지운다');
    } finally {
      saveUsageYieldSettings(defaultUsageYieldSettings());
      clearReading();
    }
  });

  test('양보 중에 설정을 끄면 곧바로 이어서 한다', async () => {
    gate.setUsageGatePollMsForTests(50);
    const ws = initWorkspace();
    const now = new Date();
    saveUsageYieldSettings(coveringNow(now));
    saveUsageReading(reading(70, new Date(now.getTime() + 60 * 60_000)));
    const run = createRun({ task: LIGHT, preset, tokenBudget: 200_000 });
    try {
      const pending = runPipeline({ runId: run.id, task: LIGHT, preset, workspacePath: ws, engine: 'claude', onEvent: () => {} });
      await sleep(300);
      assert.ok(!existsSync(join(ws, 'pm.txt')));
      saveUsageYieldSettings({ ...coveringNow(now), enabled: false });
      const result = await pending;
      assert.equal(result.status, 'completed');
    } finally {
      saveUsageYieldSettings(defaultUsageYieldSettings());
      clearReading();
    }
  });

  test('양보 중에 취소하면 아무것도 쓰지 않고 취소된다', async () => {
    gate.setUsageGatePollMsForTests(50);
    const ws = initWorkspace();
    const now = new Date();
    saveUsageYieldSettings(coveringNow(now));
    saveUsageReading(reading(70, new Date(now.getTime() + 60 * 60_000)));
    const run = createRun({ task: LIGHT, preset, tokenBudget: 200_000 });
    try {
      const pending = runPipeline({ runId: run.id, task: LIGHT, preset, workspacePath: ws, engine: 'claude', onEvent: () => {} });
      await sleep(300);
      cancelRun(run.id);
      const result = await pending;
      assert.equal(result.status, 'cancelled');
      assert.ok(!existsSync(join(ws, 'pm.txt')));
    } finally {
      saveUsageYieldSettings(defaultUsageYieldSettings());
      clearReading();
    }
  });

  test('Codex 작업은 Claude 사용량 관문과 상관없다', async () => {
    const ws = initWorkspace();
    saveUsageReading(reading(97, new Date(Date.now() + 60 * 60_000)));
    const run = createRun({ task: HEAVY, preset, tokenBudget: 200_000 });
    try {
      const result = await runPipeline({ runId: run.id, task: HEAVY, preset, workspacePath: ws, onEvent: () => {}, engine: 'codex' });
      assert.notEqual(result.status, 'paused');
      assert.ok(existsSync(join(ws, 'devops.txt')));
    } finally {
      clearReading();
    }
  });
});
