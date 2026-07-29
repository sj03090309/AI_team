import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelRun,
  isCancelled,
  registerSession,
  unregisterSession,
} from '../src/engine/cancellation.js';

test('등록된 세션이 있으면 interrupt를 호출하고 true를 반환한다', async () => {
  let interrupted = false;
  registerSession('run-1', async () => {
    interrupted = true;
  });

  const result = cancelRun('run-1');
  // interrupt() is fired-and-forgotten (void), so give its microtask a turn.
  await Promise.resolve();

  assert.equal(result, true, '세션이 등록돼 있으면 true를 반환해야 한다');
  assert.equal(interrupted, true, '실제로 interrupt가 호출돼야 한다');
  assert.equal(isCancelled('run-1'), true);

  unregisterSession('run-1');
});

test('등록된 세션이 없어도 취소 요청 자체는 기록된다', () => {
  // The gap-between-stages case: nothing is in-flight right now, but the
  // pipeline's next stage must still see this as cancelled.
  const result = cancelRun('run-2');
  assert.equal(result, false, '세션이 없으면 false를 반환한다 (인터럽트할 게 없다는 뜻)');
  assert.equal(isCancelled('run-2'), true, '그래도 취소 자체는 기록돼야 한다');
});

test('취소되지 않은 runId는 isCancelled가 false', () => {
  assert.equal(isCancelled('never-touched-run'), false);
});

test('unregisterSession 이후에도 취소 기록은 남는다 (세션 등록 여부와 취소 여부는 별개)', async () => {
  registerSession('run-3', async () => {});
  cancelRun('run-3');
  await Promise.resolve();
  unregisterSession('run-3');

  assert.equal(
    isCancelled('run-3'),
    true,
    '세션 등록 해제가 취소 기록을 지우면 안 된다 — 파이프라인이 뒤늦게 확인할 수 있다',
  );
});

test('interrupt가 예외를 던져도 취소 기록은 그대로 남는다', async () => {
  registerSession('run-4', async () => {
    throw new Error('SDK가 내부적으로 이미 죽어있었다고 가정');
  });

  assert.doesNotThrow(() => cancelRun('run-4'));
  await Promise.resolve().then(() => Promise.resolve()); // let the rejected promise's .catch settle
  assert.equal(isCancelled('run-4'), true);
});
