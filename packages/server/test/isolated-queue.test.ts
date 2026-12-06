import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M55 ①: how an isolated task is picked from the queue.
 *
 * An isolated task works in its own git worktree, so a folder that is busy
 * does not hold it back — and, the other way round, its failure leaves the
 * folder's own checkout untouched, so it does not hold anyone back. Ordinary
 * tasks keep the M12/M17 rules exactly (see queue-blocking.test.ts).
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-iso-queue-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { insertTask, updateTask, deleteTask, findNextTask, listBlockedTaskIds, listTasks } = await import('../src/db/tasks.js');

const add = (workspacePath: string, prompt: string, isolated: boolean) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath, isolated });

/**
 * Each test starts from an empty queue: findNextTask() is global, and an
 * isolated task in another folder is (by design) not excluded by folder, so the
 * old trick of excluding every other folder no longer isolates a test.
 */
function emptyQueue() {
  for (const t of listTasks()) deleteTask(t.id);
}

/** What the scheduler would pick while the folders in `busy` have an ordinary task running. */
const nextWhileBusy = (busy: string[] = []) => findNextTask(busy);

test('격리 설정은 저장되고 기본은 꺼져 있다', () => {
  emptyQueue();
  const plain = add('/tmp/iso-default', '일반', false);
  const iso = add('/tmp/iso-default', '격리', true);
  assert.equal(plain.isolated, false);
  assert.equal(iso.isolated, true);
  assert.equal(listTasks().find((t) => t.id === iso.id)?.isolated, true);
  assert.equal(updateTask(iso.id, { status: 'paused' })?.isolated, true, '다른 필드를 고쳐도 격리 설정은 그대로');
});

test('폴더가 바빠도 격리 작업은 뽑히고, 일반 작업은 안 뽑힌다', () => {
  emptyQueue();
  const ws = '/tmp/iso-busy';
  const plain = add(ws, '일반', false);
  const iso = add(ws, '격리', true);

  assert.equal(nextWhileBusy()?.id, plain.id, '아무도 일하지 않으면 순서대로');
  assert.equal(nextWhileBusy([ws])?.id, iso.id, '일반 작업이 폴더를 쓰는 중이면 격리 작업이 대신 뽑힌다');

  updateTask(iso.id, { status: 'running' });
  assert.equal(nextWhileBusy([ws]), undefined, '격리 작업이 이미 일하는 중이고 일반 작업은 폴더가 바빠서 기다린다');
});

test('실패한 일반 작업은 뒤의 일반·격리 작업을 모두 붙잡는다', () => {
  emptyQueue();
  const ws = '/tmp/iso-blocked-by-plain';
  const first = add(ws, '1단계', false);
  const second = add(ws, '2단계', false);
  const iso = add(ws, '격리', true);

  updateTask(first.id, { status: 'failed' });

  assert.equal(nextWhileBusy(), undefined);
  const blocked = listBlockedTaskIds();
  assert.ok(blocked.has(second.id) && blocked.has(iso.id), '격리 작업도 깨진 체크아웃에서 갈라져 나오니 보류');
});

test('실패한 격리 작업은 아무도 붙잡지 않는다 (자기 작업 폴더 안에서 망가졌을 뿐이다)', () => {
  emptyQueue();
  const ws = '/tmp/iso-failed-isolated';
  const iso = add(ws, '격리', true);
  const plain = add(ws, '일반', false);
  const iso2 = add(ws, '격리 둘째', true);

  updateTask(iso.id, { status: 'failed' });

  const blocked = listBlockedTaskIds();
  assert.ok(!blocked.has(plain.id) && !blocked.has(iso2.id));
  assert.equal(nextWhileBusy()?.id, plain.id);
});
