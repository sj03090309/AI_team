import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';
import type { ActivityEntry, Artifact, SteerNote, WsEvent } from '@aiteam/shared';
import {
  ACTIVITY_CAP,
  activityLineText,
  appendActivity,
  canSteer,
  clockMinutes,
  clockSeconds,
  conversationOf,
  filesChangedCount,
  folderName,
  formatDuration,
  kindView,
  mergeActivity,
  pickPlanArtifact,
  plainError,
  rollbackSummary,
  shortSha,
  spanLabel,
  stageLabel,
  stageView,
  steerView,
  taskStatusView,
  upsertNote,
} from '../src/components/journey/journeyModel';
import { installStorage } from './helpers';

// runStore persists the assistant thread to sessionStorage; give it one first.
installStorage('sessionStorage');
const { useJourneyStore } = await import('../src/store/journeyStore');
const { useRunStore } = await import('../src/store/runStore');

/** A local-time ISO string, so the clock assertions hold in any time zone. */
const at = (h: number, m: number, s = 0, day = 6) => new Date(2026, 11, day, h, m, s).toISOString();

function entry(id: number, overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return { id, runId: 'r1', stage: 'backend', role: 'backend', kind: 'edit', target: 'src/a.ts', at: at(21, 41, 30), ...overrides };
}

function note(id: number, overrides: Partial<SteerNote> = {}): SteerNote {
  return { id, runId: 'r1', text: '버튼은 초록으로', createdAt: at(21, 50), consumedAt: null, consumedStage: null, ...overrides };
}

function artifact(id: string, type: Artifact['type'], createdAt: string, payload: unknown = { summary: id }): Artifact {
  return { id, runId: 'r1', type, producedBy: 'pm', parentIds: [], createdAt, payload };
}

describe('stage glyphs (M55)', () => {
  test('each stage status gets its own glyph and a word, never colour alone', () => {
    assert.deepEqual(
      (['completed', 'running', 'pending', 'failed', 'skipped'] as const).map((s) => stageView(s).glyph),
      ['✓', '●', '○', '✕', '−'],
    );
    const words = (['completed', 'running', 'pending', 'failed', 'skipped'] as const).map((s) => stageView(s).label);
    assert.equal(new Set(words).size, 5);
    for (const w of words) assert.ok(w.length > 0);
  });

  test('a stage is named by the role it ran as, falling back to the stage name', () => {
    const stages = [{ stage: 'ui', role: 'frontend', status: 'completed', startedAt: null, endedAt: null, commitSha: null, canRollbackTo: false }] as const;
    assert.equal(stageLabel('ui', stages), '화면 담당');
    assert.equal(stageLabel('backend', stages), '서버 담당');
    assert.equal(stageLabel('mystery', stages), 'mystery');
  });
});

describe('activity lines (M55)', () => {
  test('a line reads time, role, kind, target', () => {
    assert.equal(activityLineText(entry(1)), '21:41:30  서버 담당  edit  src/a.ts');
    assert.equal(
      activityLineText(entry(2, { role: 'pm', kind: 'read', target: 'README.md' })),
      '21:41:30  기획자  read  README.md',
    );
  });

  test('kind colours: read blue, edit/write green, run yellow, search/other muted', () => {
    assert.equal(kindView('read').color, 'var(--jarvis)');
    assert.equal(kindView('edit').color, 'var(--accent)');
    assert.equal(kindView('write').color, 'var(--accent)');
    assert.equal(kindView('run').color, 'var(--warn)');
    assert.equal(kindView('search').color, 'var(--text-3)');
    assert.equal(kindView('other').color, 'var(--text-3)');
  });

  test('a kind the server adds later still renders, as itself and muted', () => {
    const v = kindView('deploy');
    assert.equal(v.token, 'deploy');
    assert.equal(v.color, 'var(--text-3)');
  });

  test('clock helpers use the viewer clock and survive a bad date', () => {
    assert.equal(clockSeconds(at(9, 5, 3)), '09:05:03');
    assert.equal(clockMinutes(at(21, 41, 59)), '21:41');
    assert.equal(clockSeconds('not a date'), '--:--:--');
    assert.equal(clockMinutes(null), '--:--');
  });

  test('mergeActivity drops duplicates, sorts oldest first and keeps the newest cap', () => {
    const merged = mergeActivity([entry(3), entry(1), entry(2)], [entry(3), entry(4)]);
    assert.deepEqual(merged.map((e) => e.id), [1, 2, 3, 4]);

    const many = Array.from({ length: ACTIVITY_CAP + 25 }, (_, i) => entry(i + 1));
    const capped = mergeActivity(many, []);
    assert.equal(capped.length, ACTIVITY_CAP);
    assert.equal(capped[0].id, 26);
    assert.equal(capped[capped.length - 1].id, ACTIVITY_CAP + 25);
  });

  test('appendActivity ignores a line it already has and trims from the top', () => {
    const list = [entry(1), entry(2)];
    assert.equal(appendActivity(list, entry(2)), list);
    assert.deepEqual(appendActivity(list, entry(3)).map((e) => e.id), [1, 2, 3]);
    assert.deepEqual(appendActivity(list, entry(3), 2).map((e) => e.id), [2, 3]);
  });
});

describe('time and ids (M55)', () => {
  test('formatDuration says it the way a person would', () => {
    assert.equal(formatDuration(0), '0초');
    assert.equal(formatDuration(42_000), '42초');
    assert.equal(formatDuration(192_000), '3분 12초');
    assert.equal(formatDuration(14 * 60_000 + 3_000), '14분');
    assert.equal(formatDuration(65 * 60_000), '1시간 5분');
    assert.equal(formatDuration(2 * 3_600_000), '2시간');
    assert.equal(formatDuration(-5), '0초');
  });

  test('spanLabel: finished, running, never started, and across midnight', () => {
    assert.equal(spanLabel(at(21, 41), at(21, 55), false), '21:41 → 21:55 (14분)');
    assert.equal(spanLabel(at(21, 41), null, true), '21:41 → 지금');
    assert.equal(spanLabel(at(21, 41), null, false), '21:41 →');
    assert.equal(spanLabel(null, null, false), '—');
    assert.equal(spanLabel(at(23, 50), at(2, 10, 0, 7), false), '23:50 → 12/7 02:10 (2시간 20분)');
    assert.equal(spanLabel(at(21, 41, 0), at(21, 41, 0), false), '21:41 → 21:41');
  });

  test('shortSha and folderName', () => {
    assert.equal(shortSha('a1b2c3d4e5f6'), 'a1b2c3d');
    assert.equal(shortSha(null), '');
    assert.equal(folderName('/Users/me/projects/app'), 'app');
    assert.equal(folderName('/Users/me/projects/app/'), 'app');
    assert.equal(folderName('C:\\work\\shop'), 'shop');
  });
});

describe('task header (M55)', () => {
  test('a task held for plan approval does not claim to be resting', () => {
    assert.equal(taskStatusView({ status: 'paused', holdReason: 'plan-approval' }).label, '계획 확인 기다리는 중');
    assert.equal(taskStatusView({ status: 'paused', holdReason: null }).label, '쉬는 중');
    assert.equal(taskStatusView({ status: 'running' }).glyph, '●');
    assert.equal(taskStatusView({ status: 'completed' }).label, '다 됐어요');
  });

  test('only a task that still has a next stage can be steered', () => {
    for (const s of ['pending', 'running', 'paused'] as const) assert.equal(canSteer({ status: s }), true);
    for (const s of ['completed', 'needs-review', 'failed', 'cancelled'] as const) assert.equal(canSteer({ status: s }), false);
  });
});

describe('steer notes (M55)', () => {
  test('an unconsumed note says it waits for the next stage', () => {
    const v = steerView(note(1));
    assert.equal(v.delivered, false);
    assert.match(v.text, /다음 단계가 시작될 때/);
  });

  test('a consumed note names the stage that got it, from the fetch or from the socket', () => {
    assert.equal(steerView(note(1, { consumedStage: 'qa' })).text, '다음 단계에 전달됨 · 테스트 담당');
    assert.deepEqual(steerView(note(1), undefined, 'backend'), { delivered: true, text: '다음 단계에 전달됨 · 서버 담당' });
  });

  test('upsertNote replaces by id and keeps oldest first', () => {
    const list = upsertNote([note(2), note(1)], note(2, { consumedStage: 'qa' }));
    assert.deepEqual(list.map((n) => n.id), [1, 2]);
    assert.equal(list[1].consumedStage, 'qa');
  });
});

describe('plan approval and conversation (M55)', () => {
  test('the plan shown is the newest plan artifact, not a design or review', () => {
    const picked = pickPlanArtifact([
      artifact('old', 'plan', '2026-12-06T10:00:00.000Z'),
      artifact('review', 'review', '2026-12-06T12:00:00.000Z'),
      artifact('new', 'plan', '2026-12-06T11:00:00.000Z'),
    ]);
    assert.equal(picked?.id, 'new');
    assert.equal(pickPlanArtifact([artifact('d', 'design', '2026-12-06T10:00:00.000Z')]), undefined);
  });

  test('the conversation is oldest first and counts changed files', () => {
    const list = conversationOf([artifact('b', 'diff', '2026-12-06T11:00:00.000Z'), artifact('a', 'plan', '2026-12-06T10:00:00.000Z')]);
    assert.deepEqual(list.map((a) => a.id), ['a', 'b']);
    assert.equal(filesChangedCount(artifact('c', 'diff', '2026-12-06T10:00:00.000Z', { summary: '', filesChanged: ['a', 'b'] })), 2);
    assert.equal(filesChangedCount(artifact('d', 'plan', '2026-12-06T10:00:00.000Z')), 0);
  });

  test('rollbackSummary lists the revert commits and says history stays', () => {
    const text = rollbackSummary({ reverted: ['aaaaaaa1111', 'bbbbbbb2222'], head: 'ccccccc' });
    assert.match(text, /변경 2개/);
    assert.match(text, /aaaaaaa, bbbbbbb/);
    assert.match(text, /지난 기록은 그대로/);
    assert.match(rollbackSummary({ reverted: [], head: 'ccccccc' }), /되돌릴 변경이 없었어요/);
  });
});

describe('error wording (M55)', () => {
  test('the HTTP code is dropped and the next step is said', () => {
    assert.equal(plainError('단계를 불러오지 못했어요 (HTTP 500)'), '단계를 불러오지 못했어요. 잠시 뒤 다시 눌러 주세요.');
  });

  test('a Korean message from the server passes through untouched', () => {
    assert.equal(plainError('실행 중에는 되돌릴 수 없어요. 끝난 뒤에 다시 눌러 주세요.'), '실행 중에는 되돌릴 수 없어요. 끝난 뒤에 다시 눌러 주세요.');
  });

  test('a dropped connection (English, or nothing) becomes a Korean sentence', () => {
    assert.match(plainError('Failed to fetch'), /서버에 닿지 못했어요/);
    assert.match(plainError(null), /서버에 닿지 못했어요/);
  });
});

describe('journeyStore (M55)', () => {
  const initial = useJourneyStore.getState();
  const store = () => useJourneyStore.getState();
  beforeEach(() => useJourneyStore.setState(initial, true));

  test('open and close', () => {
    store().open('t1');
    assert.equal(store().openTaskId, 't1');
    store().close();
    assert.equal(store().openTaskId, null);
  });

  test('live lines are kept only for the run being watched', () => {
    store().pushActivity(entry(1));
    assert.deepEqual(store().activityByRun, {}, 'nothing watched yet — dropped');

    store().watchRun('r1');
    store().pushActivity(entry(1));
    store().pushActivity(entry(2, { runId: 'other' }));
    store().pushActivity(entry(1));
    assert.deepEqual(store().activityByRun.r1.map((e) => e.id), [1]);
    assert.equal(store().activityByRun.other, undefined);
  });

  test('the live feed holds at most the newest cap', () => {
    store().watchRun('r1');
    for (let i = 1; i <= ACTIVITY_CAP + 10; i++) store().pushActivity(entry(i));
    const list = store().activityByRun.r1;
    assert.equal(list.length, ACTIVITY_CAP);
    assert.equal(list[0].id, 11);
  });

  test('watching a different run, or closing, clears the feed', () => {
    store().watchRun('r1');
    store().pushActivity(entry(1));
    store().watchRun('r1');
    assert.equal(store().activityByRun.r1.length, 1, 'same run — kept');
    store().watchRun('r2');
    assert.deepEqual(store().activityByRun, {});

    store().watchRun('r1');
    store().pushActivity(entry(2));
    store().close();
    assert.deepEqual(store().activityByRun, {});
    assert.equal(store().watchedRunId, null);
  });

  test('steer-consumed marks only the watched run and asks sections to refetch', () => {
    store().watchRun('r1');
    const before = store().refreshTick;
    store().markSteerConsumed({ type: 'steer-consumed', runId: 'r2', noteId: 7, stage: 'qa' });
    assert.deepEqual(store().steerConsumed, {});
    assert.equal(store().refreshTick, before);
    store().markSteerConsumed({ type: 'steer-consumed', runId: 'r1', noteId: 7, stage: 'qa' });
    assert.deepEqual(store().steerConsumed, { 7: 'qa' });
    assert.equal(store().refreshTick, before + 1);
  });
});

describe('runStore forwards the M55 socket events (M55)', () => {
  const initial = useJourneyStore.getState();
  beforeEach(() => useJourneyStore.setState(initial, true));
  const apply = (e: WsEvent) => useRunStore.getState().applyEvent(e);

  test("'activity' lands in the journey feed of the watched run", () => {
    useJourneyStore.getState().watchRun('r1');
    apply({ type: 'activity', entry: entry(5, { target: 'src/api/export.ts' }) });
    assert.equal(useJourneyStore.getState().activityByRun.r1[0].target, 'src/api/export.ts');
  });

  test("'steer-consumed' is marked for the journey", () => {
    useJourneyStore.getState().watchRun('r1');
    apply({ type: 'steer-consumed', runId: 'r1', noteId: 3, stage: 'frontend' });
    assert.equal(useJourneyStore.getState().steerConsumed[3], 'frontend');
  });

  test('stage events ask the journey to refetch', () => {
    const before = useJourneyStore.getState().refreshTick;
    apply({ type: 'stage-started', runId: 'r1', stage: 'pm', agent: 'pm', status: 'running', startedAt: at(21, 41) });
    apply({ type: 'stage-completed', runId: 'r1', stage: 'pm', agent: 'pm', status: 'completed', completedAt: at(21, 45) });
    assert.equal(useJourneyStore.getState().refreshTick, before + 2);
  });
});
