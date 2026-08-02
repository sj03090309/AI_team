import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M17: a failure holds back everything queued behind it in the same folder.
 *
 * Tasks in one workspace are a chain — each builds on the files the previous
 * ones committed. A ten-task project where step 3 dies used to keep running
 * steps 4–10 on top of a half-finished checkout, so the owner woke up to seven
 * tasks that had all "run" against a state nobody intended. This is what makes
 * a long queue safe to leave alone overnight.
 *
 * Each test uses its own workspace path, and asks findNextTask() to consider
 * only that one — the queue is global and ordered by insertion, so otherwise
 * leftovers from an earlier test would answer every question.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-blocking-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { insertTask, updateTask, findNextTask, listBlockedTaskIds, listTasks } = await import(
  '../src/db/tasks.js'
);

const add = (workspacePath: string, prompt: string) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath });

/** Next task within `ws` only — every other workspace is excluded. */
function nextIn(ws: string) {
  const others = [...new Set(listTasks().map((t) => t.workspacePath))].filter((p) => p !== ws);
  return findNextTask(others);
}

test('같은 폴더에서 앞 작업이 실패하면 뒤 작업은 시작되지 않는다', () => {
  const ws = '/tmp/proj-chain';
  const first = add(ws, '1단계');
  const second = add(ws, '2단계');
  const third = add(ws, '3단계');

  assert.equal(nextIn(ws)?.id, first.id, '정상 상태에서는 순서대로 첫 번째가 뽑힌다');

  updateTask(first.id, { status: 'failed' });

  assert.equal(
    nextIn(ws),
    undefined,
    '깨진 폴더에서 다음 작업이 뽑히면 반쯤 망가진 체크아웃 위에서 계속 돈다',
  );

  const blocked = listBlockedTaskIds();
  assert.ok(blocked.has(second.id) && blocked.has(third.id), '뒤 작업들이 보류로 표시돼야 한다');
  assert.ok(!blocked.has(first.id), '실패한 작업 자신은 보류가 아니다');
});

test('다른 폴더는 영향을 받지 않는다 (프로젝트끼리 독립)', () => {
  const ws = '/tmp/proj-other';
  const t = add(ws, '무관한 프로젝트');
  assert.equal(nextIn(ws)?.id, t.id, '무관한 프로젝트까지 멈추면 안 된다');
  assert.ok(!listBlockedTaskIds().has(t.id));
});

test('실패한 작업을 다시 시도하면 뒤 작업이 풀린다', () => {
  const ws = '/tmp/proj-retry';
  const failed = add(ws, '1단계');
  const behind = add(ws, '2단계');
  updateTask(failed.id, { status: 'failed' });
  assert.ok(listBlockedTaskIds().has(behind.id));

  // 재시도는 'paused' + runId 유지로 되돌린다 (routes.ts의 /retry 참고).
  updateTask(failed.id, { status: 'paused' });
  assert.ok(!listBlockedTaskIds().has(behind.id), '막고 있던 원인이 사라지면 보류도 풀려야 한다');
});

test('취소는 뒤 작업을 막지 않는다 (오너가 의도한 중단)', () => {
  const ws = '/tmp/proj-cancel';
  const stopped = add(ws, '1단계');
  const behind = add(ws, '2단계');

  updateTask(stopped.id, { status: 'failed' });
  assert.ok(listBlockedTaskIds().has(behind.id), '실패는 막는다');

  updateTask(stopped.id, { status: 'cancelled' });
  assert.ok(!listBlockedTaskIds().has(behind.id), '취소는 막지 않는다');
  assert.equal(nextIn(ws)?.id, behind.id);
});

test('이미 시작된(쉬는 중) 작업은 앞선 실패에 발이 묶이지 않는다', () => {
  // 한도에 걸려 멈춘 작업은 자기 단계를 이미 커밋해 뒀으므로 끝까지 갈 수 있어야 한다.
  const ws = '/tmp/proj-paused';
  const failed = add(ws, '1단계');
  const inFlight = add(ws, '2단계');
  updateTask(failed.id, { status: 'failed' });
  updateTask(inFlight.id, { status: 'paused' });

  assert.equal(nextIn(ws)?.id, inFlight.id, '실행 중이던 작업은 재개될 수 있어야 한다');
  assert.ok(!listBlockedTaskIds().has(inFlight.id), '이미 시작된 작업은 보류 표시 대상이 아니다');
});
