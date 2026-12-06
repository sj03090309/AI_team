import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  canFollowUp,
  engineSubmitBlock,
  filterTasks,
  latestTaskPerWorkspace,
  LAST_ENGINE_KEY,
  minutesSince,
  planFirstHint,
  planHint,
  precheckKey,
  rememberedEngine,
  soloHint,
  rememberWorkspace,
  LAST_WORKSPACE_KEY,
  splitPromptLines,
  taskBucket,
} from '../src/components/taskQueue/taskQueueModel';
import { installStorage, makeTask } from './helpers';

describe('splitPromptLines', () => {
  test('one task per non-empty line, list bullets stripped', () => {
    const text = '- 로그인 만들기\n\n  * 회원가입\n· 비밀번호 찾기\n   \n그냥 한 줄\n-붙은 대시';
    assert.deepEqual(splitPromptLines(text), ['로그인 만들기', '회원가입', '비밀번호 찾기', '그냥 한 줄', '붙은 대시']);
  });

  test('a hyphen inside a line is kept', () => {
    assert.deepEqual(splitPromptLines('build-fix 고치기'), ['build-fix 고치기']);
    assert.deepEqual(splitPromptLines('\n \n'), []);
  });
});

describe('filtering', () => {
  test('statuses map onto the three chip buckets', () => {
    assert.equal(taskBucket('completed'), 'done');
    for (const s of ['failed', 'cancelled', 'needs-review'] as const) assert.equal(taskBucket(s), 'stopped');
    for (const s of ['pending', 'running', 'paused'] as const) assert.equal(taskBucket(s), 'active');
  });

  const tasks = [
    makeTask({ id: 'a', status: 'running', title: 'Login Page', workspacePath: '/w/shop' }),
    makeTask({ id: 'b', status: 'completed', prompt: '가계부 앱', workspacePath: '/w/money' }),
    makeTask({ id: 'c', status: 'needs-review', prompt: 'API 서버', workspacePath: '/w/Shop-API' }),
    makeTask({ id: 'd', status: 'paused', prompt: '배포 설정', workspacePath: '/w/infra' }),
  ];
  const ids = (ts: { id: string }[]) => ts.map((t) => t.id);

  test('chips filter by bucket and keep list order', () => {
    assert.deepEqual(ids(filterTasks(tasks, 'all', '')), ['a', 'b', 'c', 'd']);
    assert.deepEqual(ids(filterTasks(tasks, 'active', '')), ['a', 'd']);
    assert.deepEqual(ids(filterTasks(tasks, 'done', '')), ['b']);
    assert.deepEqual(ids(filterTasks(tasks, 'stopped', '')), ['c']);
  });

  test('search is trimmed, case-insensitive, and covers title, prompt and folder', () => {
    assert.deepEqual(ids(filterTasks(tasks, 'all', '  login ')), ['a']);
    assert.deepEqual(ids(filterTasks(tasks, 'all', '가계부')), ['b']);
    assert.deepEqual(ids(filterTasks(tasks, 'all', 'shop')), ['a', 'c']);
    assert.deepEqual(ids(filterTasks(tasks, 'active', 'shop')), ['a']);
    assert.deepEqual(ids(filterTasks(tasks, 'all', 'nothing-matches')), []);
  });
});

describe('follow-ups', () => {
  const chain = [
    makeTask({ id: 'first', status: 'completed', workspacePath: '/w/app', position: 1 }),
    makeTask({ id: 'second', status: 'completed', workspacePath: '/w/app', position: 5 }),
    makeTask({ id: 'other', status: 'completed', workspacePath: '/w/other', position: 3 }),
  ];

  test('only the newest task per folder (by position, not list order) is "latest"', () => {
    const reversed = [...chain].reverse();
    assert.deepEqual([...latestTaskPerWorkspace(reversed)].sort(), ['other', 'second']);
    assert.deepEqual([...latestTaskPerWorkspace([])], []);
  });

  test('a follow-up needs a completed task that nothing newer has built on', () => {
    assert.equal(canFollowUp(chain, 'second'), true);
    assert.equal(canFollowUp(chain, 'other'), true);
    assert.equal(canFollowUp(chain, 'first'), false, 'a newer task exists in the same folder');
    assert.equal(canFollowUp(chain, 'missing'), false);
    const running = [...chain, makeTask({ id: 'r', status: 'running', workspacePath: '/w/x', position: 9 })];
    assert.equal(canFollowUp(running, 'r'), false, 'not finished yet');
    // A newer *pending* task in the folder also blocks building on the old result.
    const queued = [...chain, makeTask({ id: 'q', status: 'pending', workspacePath: '/w/other', position: 10 })];
    assert.equal(canFollowUp(queued, 'other'), false);
  });
});

describe('planHint', () => {
  const base = { splitLines: false, lineCount: 0, preset: 'auto', plan: null, engine: 'codex' as const };

  test('split mode counts the lines', () => {
    assert.equal(planHint({ ...base, splitLines: true, lineCount: 3 }), '줄마다 하나씩, 3개의 일로 나눠서 맡길게요.');
  });

  test('a named preset spells out its flow', () => {
    assert.equal(planHint({ ...base, preset: 'build-fix' }), '기획자 → 환경 담당 → 팀장 순서로 일해요.');
    assert.equal(planHint({ ...base, preset: 'unknown-preset' }), ' 순서로 일해요.');
  });

  test('an auto plan names the team and the engine', () => {
    const plan = { kind: 'ui', size: 'small', reason: '', stages: ['frontend'] } as const;
    assert.equal(planHint({ ...base, plan: { ...plan } }), '화면 담당이 맡을 것 같아요 (Codex로).');
    assert.equal(
      planHint({ ...base, engine: 'claude', plan: { ...plan, stages: ['pm', 'backend', 'techlead'] } }),
      '기획자 → 서버 담당 → 팀장 순서로 일할 것 같아요 (Claude Code로).',
    );
  });

  test('without a plan yet it explains what will appear', () => {
    assert.equal(planHint(base), '적어주시면 누가 맡을지 여기서 알려드려요.');
  });

  test('혼자 빠르게: the plan from the check names the one engineer', () => {
    assert.equal(planHint({ ...base, plan: { stages: ['backend'] } }), '서버 담당이 맡을 것 같아요 (Codex로).');
  });
});

describe('submit-time check (M59)', () => {
  const card = { prompt: '커밋 푸시해줘', preset: 'auto', planFirst: false, solo: false, workspacePath: '/w', engine: 'claude' as const };

  test('the key changes with anything that changes the answer, and ignores outer spaces', () => {
    assert.equal(precheckKey(card), precheckKey({ ...card, prompt: '  커밋 푸시해줘\n' }));
    assert.equal(precheckKey({ prompt: 'x' }), precheckKey({ prompt: 'x', preset: 'auto', planFirst: false, solo: false }));
    for (const change of [{ prompt: '커밋만 해줘' }, { solo: true }, { planFirst: true }, { preset: 'build-fix' }, { workspacePath: '/v' }, { engine: 'codex' as const }]) {
      assert.notEqual(precheckKey({ ...card, ...change }), precheckKey(card), JSON.stringify(change));
    }
  });

  test('계획 먼저 explains what it means together with 혼자 빠르게', () => {
    assert.match(planFirstHint(false), /계획부터/);
    assert.match(planFirstHint(true), /기획자가 계획만 먼저.*한 명이 바로/);
  });

  test('혼자 빠르게 says why it is off for a named team', () => {
    assert.match(soloHint('auto'), /한 명만/);
    assert.match(soloHint('build-fix'), /직접 고른 팀 구성에는 쓰이지 않아요/);
  });
});

describe('engine readiness', () => {
  test('a ready engine lets the task through', () => {
    assert.equal(engineSubmitBlock(false, { ready: true, reason: null }, null), null);
  });

  test('blocked while checking, then explains why in the most specific words available', () => {
    assert.match(engineSubmitBlock(true, { ready: true, reason: null }, null)!, /확인하고 있어요/);
    assert.equal(engineSubmitBlock(false, { ready: false, reason: 'codex 로그인 필요' }, 'fetch failed'), 'fetch failed');
    assert.equal(engineSubmitBlock(false, { ready: false, reason: 'codex 로그인 필요' }, null), 'codex 로그인 필요');
    assert.equal(engineSubmitBlock(false, undefined, null), '선택한 AI에 로그인한 뒤 상태를 다시 확인해 주세요.');
  });
});

describe('small helpers', () => {
  test('minutesSince floors and never goes negative', () => {
    const t0 = Date.parse('2026-12-06T00:00:00.000Z');
    assert.equal(minutesSince(t0 + 59_999, '2026-12-06T00:00:00.000Z'), 0);
    assert.equal(minutesSince(t0 + 12 * 60_000 + 30_000, '2026-12-06T00:00:00.000Z'), 12);
    assert.equal(minutesSince(t0 - 5 * 60_000, '2026-12-06T00:00:00.000Z'), 0);
  });

  test('the engine choice defaults to Claude, keeps a pick, and survives a missing or broken storage', () => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    assert.equal(rememberedEngine(), 'claude');
    const storage = installStorage('localStorage');
    assert.equal(rememberedEngine(), 'claude');
    storage.setItem(LAST_ENGINE_KEY, 'codex');
    assert.equal(rememberedEngine(), 'codex');
    storage.setItem(LAST_ENGINE_KEY, 'something-else');
    assert.equal(rememberedEngine(), 'claude');
    storage.setItem('aiteam.engine.v2', 'codex');
    storage.removeItem(LAST_ENGINE_KEY);
    assert.equal(rememberedEngine(), 'claude', 'a pick made under the old Codex default is not carried over');
  });

  test('remembering a folder never throws', () => {
    const storage = installStorage('localStorage');
    rememberWorkspace('/w/app');
    assert.equal(storage.getItem(LAST_WORKSPACE_KEY), '/w/app');
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    assert.doesNotThrow(() => rememberWorkspace('/w/other'));
  });
});
