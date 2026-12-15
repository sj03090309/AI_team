import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ArtifactType } from '@aiteam/shared';
import type { StageDefinition } from '../src/presets/feature-dev.js';
import { initWorkspace, useTestDb } from './helpers.js';

/**
 * M60 돈 줄이기, end to end on the fake engine: which stages run on Opus, where
 * the CEO's verdict sits, and what the ledger remembers about each session.
 */

useTestDb('aiteam-spend-', { fakeEngine: true });
// Big enough that the small-diff auto-approve doesn't skip the review sessions.
process.env.AITEAM_TEST_BIG_DIFF = '1';
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { maybeScheduleRework } = await import('../src/orchestrator/rework.js');
const { summaryCapFor } = await import('../src/orchestrator/context.js');
const { loadAgentDefinition } = await import('../src/agents/loader.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { listLedgerByRun } = await import('../src/db/ledger.js');
const { composePipeline } = await import('../src/presets/compose.js');
const { config } = await import('../src/config.js');

test('무거운 작업이라도 Opus는 첫 구현만 — 반려 뒤 재작업은 Sonnet으로 (M60)', async () => {
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  try {
    const preset = composePipeline('backend', 'medium');
    const task = '인증 모듈 전체를 리팩터링해줘';
    const run = createRun({ task, preset, tokenBudget: 200_000 });
    await runPipeline({ runId: run.id, task, preset, workspacePath: initWorkspace(), engine: 'claude' });

    const rows = listLedgerByRun(run.id).map((r) => `${r.agent}:${r.model}`);
    const { opus, sonnet } = config.models;
    assert.deepEqual(rows, [
      `pm:${sonnet}`,
      `backend:${opus}`,
      `techlead:${sonnet}`,
      `backend:${sonnet}`,
      `techlead:${sonnet}`,
    ]);
  } finally {
    delete process.env.AITEAM_TEST_REJECT_STAGE;
  }
});

test('CEO 판정은 재작업과 재검토가 끝난 뒤 마지막에 — 고치기 전 코드를 판정하지 않는다 (M60)', async () => {
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  try {
    const preset = composePipeline('backend', 'large');
    assert.equal(preset.stages.at(-1)?.stage, 'ceo');
    const task = '인증 모듈 전체를 리팩터링해줘';
    const run = createRun({ task, preset, tokenBudget: 200_000 });
    await runPipeline({ runId: run.id, task, preset, workspacePath: initWorkspace(), engine: 'claude' });

    const agents = listLedgerByRun(run.id).map((r) => r.agent);
    assert.deepEqual(agents.slice(-4), ['techlead', 'backend', 'techlead', 'ceo']);
    assert.equal(agents.filter((a) => a === 'ceo').length, 1, 'CEO는 한 번만');
    // The direction artifact is the run's last word, after the second review.
    const types = listArtifactsByRun(run.id).map((a) => a.type);
    assert.equal(types.at(-1), 'direction');
    assert.ok(types.lastIndexOf('review') < types.lastIndexOf('direction'));
  } finally {
    delete process.env.AITEAM_TEST_REJECT_STAGE;
  }
});

test('장부: 산출물을 낸 세션은 그 산출물 id를, 중간에 멈춘 세션은 빈칸을 남긴다 (M60)', async () => {
  const preset = composePipeline('backend', 'medium');
  const task = '사용자 API에 필터를 추가해줘';
  const run = createRun({ task, preset, tokenBudget: 200_000 });
  const args = { runId: run.id, task, preset, workspacePath: initWorkspace(), engine: 'claude' as const };

  process.env.AITEAM_TEST_RL_STAGE = 'backend';
  try {
    assert.equal((await runPipeline(args)).status, 'paused');
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
  }
  assert.equal((await runPipeline(args)).status, 'completed');

  const artifacts = new Map(listArtifactsByRun(run.id).map((a) => [a.id, a]));
  const rows = listLedgerByRun(run.id);
  assert.deepEqual(
    rows.map((r) => `${r.agent}:${r.artifactId ? artifacts.get(r.artifactId)?.type : 'none'}`),
    ['pm:plan', 'backend:none', 'backend:diff', 'techlead:review'],
  );
  for (const r of rows.filter((x) => x.artifactId)) {
    assert.equal(artifacts.get(r.artifactId!)?.producedBy, r.agent);
  }
});

test('기획자는 잘리는 길이보다 짧게, 수용 기준을 먼저 쓰라고 듣는다 (M60)', () => {
  // 8개 중 4개 계획이 정확히 6001자 — 잘린 끝에 있던 수용 기준이 팀에 안 갔다.
  const pm = loadAgentDefinition('pm')!;
  const cap = summaryCapFor('plan');
  const told = Number(/전체 (\d+)자 이내/.exec(pm.systemPrompt)?.[1]);
  assert.ok(told > 0 && told <= cap - 1500, `목표 ${told}자는 자르는 길이 ${cap}자보다 넉넉히 짧아야 한다`);
  assert.equal(Number(/앞부분 (\d+)자까지만/.exec(pm.systemPrompt)?.[1]), cap, '기획자에게 알려 준 자르는 길이가 실제와 같아야 한다');
  const criteria = pm.systemPrompt.indexOf('**수용 기준**');
  const scope = pm.systemPrompt.indexOf('**범위**');
  const edges = pm.systemPrompt.indexOf('**엣지 케이스**');
  assert.ok(criteria !== -1 && criteria < scope && criteria < edges, '수용 기준이 산출물 목록 앞쪽에');
});

test('재작업 배정: 아직 안 돈 CEO만 맨 뒤로 옮기고, 이미 지난 단계는 건드리지 않는다 (M60)', () => {
  const S = (stage: string, produces: ArtifactType): StageDefinition => ({
    stage,
    consumes: [],
    produces,
    permissionMode: 'plan',
    maxTurns: 1,
  });
  const verdict = { summary: '조건부 승인 — 고칠 곳이 있어요' };

  const stages = [S('pm', 'plan'), S('backend', 'diff'), S('techlead', 'review'), S('ceo', 'direction')];
  maybeScheduleRework(stages, new Map([['diff', {}]]), stages[2], verdict);
  assert.deepEqual(
    stages.map((s) => `${s.stage}:${s.produces}`),
    ['pm:plan', 'backend:diff', 'techlead:review', 'backend:rework', 'techlead:review', 'ceo:direction'],
  );

  // A CEO placed before the review (an odd preset) has already had its turn.
  const early = [S('pm', 'plan'), S('backend', 'diff'), S('ceo', 'direction'), S('techlead', 'review')];
  maybeScheduleRework(early, new Map([['diff', {}]]), early[3], verdict);
  assert.deepEqual(
    early.map((s) => s.stage),
    ['pm', 'backend', 'ceo', 'techlead', 'backend', 'techlead'],
  );
});

test('풀스택 반려가 화면 파일만 짚으면 화면 담당이 고친다', async () => {
  process.env.AITEAM_TEST_STAGE_FILES = JSON.stringify({
    backend: { 'todos.ts': 'export const todos: string[] = [];\n' },
    frontend: { 'TodoList.tsx': 'export const TodoList = () => null;\n' },
  });
  process.env.AITEAM_TEST_STAGE_REPORT = JSON.stringify({
    techlead: '판정: 조건부 승인\n핵심 근거: 빈 목록 화면이 없어요\n1. TodoList.tsx:1 — 목록이 비면 흰 화면이에요 (중요)',
  });
  try {
    const preset = composePipeline('fullstack', 'medium');
    const task = '할 일 목록 화면과 API를 추가해줘';
    const run = createRun({ task, preset, tokenBudget: 200_000 });
    await runPipeline({ runId: run.id, task, preset, workspacePath: initWorkspace(), engine: 'claude' });

    assert.deepEqual(
      listLedgerByRun(run.id).map((r) => r.agent),
      ['pm', 'backend', 'frontend', 'techlead', 'frontend', 'techlead'],
    );
    assert.equal(listArtifactsByRun(run.id).find((a) => a.type === 'rework')?.producedBy, 'frontend');
  } finally {
    delete process.env.AITEAM_TEST_STAGE_FILES;
    delete process.env.AITEAM_TEST_STAGE_REPORT;
  }
});

test('재작업 배정: 화면 쪽이 확실할 때만 화면 담당, 애매하면 서버 담당', () => {
  const S = (stage: string, produces: ArtifactType): StageDefinition => ({
    stage,
    consumes: [],
    produces,
    permissionMode: 'plan',
    maxTurns: 1,
  });
  const changed = (...filesChanged: string[]) => ({ payload: { filesChanged } });
  const artifacts = new Map<ArtifactType, unknown>([
    ['diff', changed('server/index.ts', 'server/api.ts', 'shared/types.ts')],
    ['ui-diff', changed('web/src/App.tsx', 'web/src/index.ts', 'web/src/api.ts', 'shared/types.ts', 'public/app.js')],
  ]);
  const fixer = (findings: string) => {
    const stages = [S('backend', 'diff'), S('frontend', 'ui-diff'), S('techlead', 'review')];
    maybeScheduleRework(stages, artifacts, stages[2], { summary: `판정: 반려\n핵심 근거: 고칠 곳\n${findings}` });
    return stages.find((s) => s.produces === 'rework')?.stage;
  };

  for (const ui of [
    '1. `web/src/App.tsx:12` — 버튼이 안 눌려요 (치명)',
    '1. App.tsx:12 — 빈 화면\n2. **중요** ./public/app.js:3 — 두 번 눌림',
    '### 1. 제목\n   web/src/api.ts:4 — 오류를 삼켜요',
    '1. /tmp/work/web/src/App.tsx:1 — 흰 화면\n\n- [교훈:frontend] 빈 상태를 확인해라',
  ]) {
    assert.equal(fixer(ui), 'frontend', ui);
  }
  for (const unsure of [
    '',
    '버튼이 안 눌려요',
    'web/src/App.tsx 를 확인하세요',
    '1. server/api.ts:3 — 500 오류',
    '1. web/src/App.tsx:1 — 빈 화면\n2. server/api.ts:3 — 500 오류',
    '1. web/src/App.tsx:1 — 빈 화면\n2. 삭제 API가 없어요',
    '1. web/src/App.tsx:1 — server/api.ts 응답과 모양이 달라요',
    '1. shared/types.ts:1 — 둘 다 바꾼 파일',
    '1. index.ts:1 — 어느 쪽인지 모를 이름',
    '1. web/src/Missing.tsx:1 — 아무도 안 바꾼 파일',
    '1. web/src/App.tsx:1 — 뒤가 잘린 보고…',
  ]) {
    assert.equal(fixer(unsure), 'backend', unsure);
  }
});
