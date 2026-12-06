import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M55-④: how a task parked on plan approval behaves in the queue. Same shape as
 * queue-blocking.test.ts (M17), because it follows the same rule: the chain
 * behind it waits, nothing else does, and the scheduler never picks the held
 * task itself.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-plan-hold-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { insertTask, updateTask, findNextTask, listBlockedTaskIds, listTasks, getTask, holdTaskForPlan, releasePlanHold } =
  await import('../src/db/tasks.js');

const add = (workspacePath: string, prompt: string) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath });

/** Next task within `ws` only — every other workspace is excluded. */
function nextIn(ws: string) {
  const others = [...new Set(listTasks().map((t) => t.workspacePath))].filter((p) => p !== ws);
  return findNextTask(others);
}

test('계획 확인을 기다리는 작업은 스케줄러가 절대 고르지 않는다', () => {
  const ws = '/tmp/hold-self';
  const t = add(ws, '계획 대기');
  updateTask(t.id, { status: 'paused' }); // 멈춘 일은 원래 다시 고를 수 있는 상태
  assert.equal(nextIn(ws)?.id, t.id, '기준선: 그냥 paused면 고른다');

  holdTaskForPlan(t.id);
  assert.equal(getTask(t.id)!.holdReason, 'plan-approval');
  assert.equal(nextIn(ws), undefined, '보류가 걸리면 고르지 않는다');

  assert.ok(releasePlanHold(t.id, null));
  assert.equal(nextIn(ws)?.id, t.id, '승인하면 다시 고를 수 있다');
});

test('같은 폴더의 뒤 작업은 기다리고(보류 표시), 앞 작업과 다른 폴더는 영향이 없다', () => {
  const ws = '/tmp/hold-chain';
  const before = add(ws, '앞 작업');
  const held = add(ws, '계획 대기 작업');
  const behind1 = add(ws, '뒤 작업 1');
  const behind2 = add(ws, '뒤 작업 2');
  const other = add('/tmp/hold-other-folder', '다른 폴더');
  updateTask(held.id, { status: 'paused' });
  holdTaskForPlan(held.id);

  assert.equal(nextIn(ws)?.id, before.id, '앞 작업은 그대로 진행된다');
  updateTask(before.id, { status: 'completed' });
  assert.equal(nextIn(ws), undefined, '앞 작업이 끝나도 뒤 작업은 계획 승인을 기다린다');

  const blocked = listBlockedTaskIds();
  assert.ok(blocked.has(behind1.id) && blocked.has(behind2.id), '뒤 작업은 보류로 보인다');
  assert.ok(!blocked.has(held.id) && !blocked.has(before.id));
  assert.ok(!blocked.has(other.id));
  assert.equal(nextIn('/tmp/hold-other-folder')?.id, other.id, '다른 폴더는 멈추지 않는다');

  releasePlanHold(held.id, null);
  assert.equal(nextIn(ws)?.id, held.id, '승인하면 계획 작업이 먼저 이어지고');
  assert.ok(!listBlockedTaskIds().has(behind1.id), '승인하면 뒤 작업의 보류 표시도 사라진다');
  updateTask(held.id, { status: 'completed' });
  assert.equal(nextIn(ws)?.id, behind1.id, '끝나면 뒤 작업이 이어진다');
});

test('이미 시작해서 쉬는 중인 뒤 작업은 계획 대기에 발이 묶이지 않는다 (실패 때와 같은 규칙)', () => {
  const ws = '/tmp/hold-paused-behind';
  const held = add(ws, '계획 대기');
  const resting = add(ws, '이미 시작한 작업');
  updateTask(held.id, { status: 'paused' });
  holdTaskForPlan(held.id);
  updateTask(resting.id, { status: 'paused' });

  assert.equal(nextIn(ws)?.id, resting.id);
  assert.ok(!listBlockedTaskIds().has(resting.id));
});

test('보류는 쉬는 중에만 의미가 있다 — 취소·완료 등 다른 상태로 바뀌면 같이 풀린다', () => {
  const ws = '/tmp/hold-cleared';
  const t = add(ws, '취소될 작업');
  const behind = add(ws, '뒤 작업');
  updateTask(t.id, { status: 'paused' });
  holdTaskForPlan(t.id);
  assert.ok(listBlockedTaskIds().has(behind.id));

  updateTask(t.id, { status: 'cancelled' });
  assert.equal(getTask(t.id)!.holdReason, null, '취소된 작업에 보류가 남아 있으면 뒤 작업이 영영 막힌다');
  assert.ok(!listBlockedTaskIds().has(behind.id));
  assert.equal(nextIn(ws)?.id, behind.id);

  // 이름이나 우선순위를 고치는 것은 보류를 건드리지 않는다.
  const kept = add('/tmp/hold-kept', '이름만 고침');
  updateTask(kept.id, { status: 'paused' });
  holdTaskForPlan(kept.id);
  updateTask(kept.id, { title: '새 이름', priority: 3 });
  assert.equal(getTask(kept.id)!.holdReason, 'plan-approval');
});

test('보류를 두 번 풀 수 없다 (더블클릭이 메모를 두 번 넣지 못하게)', () => {
  const t = add('/tmp/hold-twice', '두 번 승인');
  updateTask(t.id, { status: 'paused' });
  holdTaskForPlan(t.id);
  assert.equal(releasePlanHold(t.id, '첫 번째'), true);
  assert.equal(releasePlanHold(t.id, '두 번째'), false);
  assert.equal(releasePlanHold('없는-작업', null), false);
});
