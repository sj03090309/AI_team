import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { TestGateRecord } from '@aiteam/shared';
import { getTestGate } from '../src/api/client';
import { testGateView, toneColor } from '../src/components/shell/detail/testGateModel';
import { json, stubFetch } from './helpers';

let nextId = 1;
const rec = (over: Partial<TestGateRecord> = {}): TestGateRecord => ({
  id: nextId++,
  kind: 'check',
  command: 'pnpm test',
  source: 'package.json',
  status: 'passed',
  exitCode: 0,
  durationMs: 65_000,
  outputTail: '',
  headSha: 'abc',
  createdAt: '2026-12-07T00:00:00.000Z',
  ...over,
});
const baseline = (over: Partial<TestGateRecord> = {}) => rec({ kind: 'baseline', ...over });

describe('진행 탭 — 서버가 돌린 테스트 (M59)', () => {
  test('기록이 없으면 칸 자체를 안 그린다', () => {
    assert.equal(testGateView([]), null);
  });

  test('통과: 작업 전 → 작업 후, 명령과 걸린 시간', () => {
    const view = testGateView([baseline({ durationMs: 12_000 }), rec()])!;
    assert.equal(view.headline, '테스트 통과');
    assert.equal(view.tone, 'ok');
    assert.deepEqual(view.rows.map((r) => [r.label, r.statusText, r.duration]), [
      ['작업 전', '통과', '12초'],
      ['작업 후', '통과', '1분 5초'],
    ]);
    assert.equal(view.rows[1].command, 'pnpm test');
    assert.equal(view.rows[1].note, null);
    assert.equal(view.emptyNote, null);
  });

  test('깨뜨렸고 고쳐도 실패: 빨간색, "이번 작업이 깨뜨렸어요", 출력 끝부분이 따라온다', () => {
    const view = testGateView([
      baseline(),
      rec({ status: 'failed', exitCode: 1, outputTail: 'FAIL a.test.ts' }),
      rec({ status: 'failed', exitCode: 1, outputTail: 'FAIL a.test.ts (again)' }),
    ])!;
    assert.equal(view.headline, '테스트 실패');
    assert.equal(view.tone, 'danger');
    assert.deepEqual(view.rows.map((r) => r.label), ['작업 전', '작업 후', '다시 확인']);
    assert.match(view.rows[2].note ?? '', /이번 작업이 깨뜨렸어요/);
    assert.equal(view.rows[2].output, 'FAIL a.test.ts (again)');
    assert.equal(toneColor(view.tone), 'var(--danger)');
  });

  test('고친 뒤 통과면 마지막 결과(통과)가 제목', () => {
    const view = testGateView([baseline(), rec({ status: 'failed', exitCode: 1 }), rec({ headSha: 'fixed' })])!;
    assert.equal(view.headline, '테스트 통과');
    assert.equal(view.rows[1].tone, 'danger');
    assert.equal(view.rows[2].tone, 'ok');
  });

  test('원래부터 깨져 있던 테스트는 노란색으로, 작업을 막지 않았다고 알려 준다', () => {
    const view = testGateView([baseline({ status: 'failed', exitCode: 1 }), rec({ status: 'failed', exitCode: 1 })])!;
    assert.equal(view.headline, '원래부터 깨져 있던 테스트');
    assert.equal(view.tone, 'warn');
    assert.match(view.rows[0].note ?? '', /손대기 전부터 실패했어요 — 이 테스트가 실패해도 작업을 막지 않아요/);
    assert.match(view.rows[1].note ?? '', /원래부터 깨져 있던/);
  });

  test('명령을 못 돌렸으면 그렇게, 시간 초과는 시간 초과로', () => {
    const notRun = testGateView([baseline({ status: 'failed', exitCode: 1 }), rec({ status: 'error', exitCode: 127 })])!;
    assert.equal(notRun.headline, '테스트를 돌리지 못했어요');
    assert.equal(notRun.tone, 'muted');
    assert.match(notRun.rows[1].note ?? '', /실행하지 못했어요/);
    const slow = testGateView([baseline(), rec({ status: 'timeout', exitCode: null })])!;
    assert.equal(slow.rows[1].statusText, '시간 초과');
    assert.equal(slow.headline, '테스트 실패');
  });

  test('테스트가 없는 폴더: 줄 대신 안내 한 줄', () => {
    const view = testGateView([baseline({ status: 'none', command: '', source: null }), rec({ status: 'none', command: '', source: null })])!;
    assert.equal(view.headline, '테스트 없음');
    assert.deepEqual(view.rows, []);
    assert.match(view.emptyNote ?? '', /폴더 설정에서 테스트 명령을 정할 수 있어요/);
  });

  test('통과하던 테스트가 사라지거나 못 돌게 되면 빨간색으로 "실행되지 않아요" (M62)', () => {
    for (const gone of [rec({ status: 'none', command: '', source: null }), rec({ status: 'error', exitCode: 127 })]) {
      const view = testGateView([baseline(), gone])!;
      assert.equal(view.headline, '테스트가 이제 실행되지 않아요');
      assert.equal(view.tone, 'danger');
      assert.equal(view.rows[1].note, '작업 전에 통과하던 테스트가 이제 실행되지 않아요.');
      assert.notEqual(view.rows[1].statusText, '테스트 없음');
    }
  });

  test('한 번 실패했다가 다시 돌리니 통과: 흔들리는 테스트라고 알려 준다 (M62)', () => {
    const view = testGateView([baseline(), rec({ status: 'failed', exitCode: 1 }), rec()])!;
    assert.equal(view.headline, '테스트 통과');
    assert.equal(view.rows[1].tone, 'warn');
    assert.match(view.rows[1].note ?? '', /흔들리는 테스트였어요/);
  });

  test('타입 검사 기록은 테스트 줄과 섞지 않고 따로 (M62)', () => {
    const types = (over: Partial<TestGateRecord> = {}) =>
      rec({ subject: 'typecheck', command: 'pnpm run typecheck', ...over });
    const view = testGateView([
      baseline(),
      types({ kind: 'baseline' }),
      rec(),
      types({ status: 'failed', exitCode: 2 }),
    ])!;
    assert.equal(view.headline, '테스트 통과', '타입 검사 기록이 테스트 제목을 바꾸지 않는다');
    assert.deepEqual(view.rows.map((r) => [r.label, r.command]), [
      ['작업 전', 'pnpm test'],
      ['작업 후', 'pnpm test'],
    ]);
    assert.equal(view.typecheck?.headline, '타입 검사 실패');
    assert.equal(view.typecheck?.tone, 'danger');
    assert.deepEqual(view.typecheck?.rows.map((r) => r.label), ['작업 전', '작업 후']);
    assert.equal(testGateView([baseline(), rec()])!.typecheck, null);

    const noTests = testGateView([baseline({ status: 'none', command: '', source: null }), types({ kind: 'baseline' })])!;
    assert.equal(noTests.headline, '테스트 없음');
    assert.equal(noTests.typecheck?.headline, '타입 검사 통과');
  });

  test('줄은 최근 5개까지', () => {
    const many = [baseline(), ...Array.from({ length: 6 }, () => rec())];
    assert.equal(testGateView(many)!.rows.length, 5);
  });

  test('불러오기: 실패하면 빈 목록 (진행 탭이 깨지지 않게)', async () => {
    stubFetch((url) => (url === '/api/runs/r%201/test-gate' ? json({ records: [rec({ id: 77 })] }) : undefined));
    assert.deepEqual((await getTestGate('r 1')).map((r) => r.id), [77]);
    stubFetch(() => json({ error: 'x' }, 400));
    assert.deepEqual(await getTestGate('r1'), []);
  });
});
