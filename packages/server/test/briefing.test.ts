import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M18: the report the dashboard leads with.
 *
 * Its whole job is to answer "what happened and what do I have to do about
 * it" without the owner assembling it from four panels. So the assertions
 * here are about that: unresolved problems must never age out of the report,
 * and finished work must not pile up in it forever.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-briefing-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { buildBriefing, briefingHasNews } = await import('../src/briefing/index.js');

const add = (ws: string, prompt: string) =>
  insertTask({ id: randomUUID(), prompt, preset: 'build-fix', workspacePath: ws });

test('할 일이 없으면 아무 소식도 만들지 않는다 (빈 방에 인사하지 않는다)', () => {
  const b = buildBriefing(null);
  assert.equal(briefingHasNews(b), false);
});

test('오너가 손대야 하는 것들이 종류별로 잡힌다', () => {
  const ws = '/tmp/brief-a';
  const review = add(ws, '검토 필요한 일');
  const failed = add(ws, '실패한 일');
  const behind = add(ws, '뒤에 밀린 일');

  updateTask(review.id, { status: 'needs-review' });
  updateTask(failed.id, { status: 'failed' });

  const b = buildBriefing(null);
  assert.equal(b.needsYou.needsReview.length, 1);
  assert.equal(b.needsYou.failed.length, 1);
  // 실패 뒤에 밀린 작업은 '기다리는 중'이 아니라 '막혀 있음'으로 보고돼야 한다.
  assert.deepEqual(
    b.needsYou.blocked.map((i) => i.taskId),
    [behind.id],
  );
  assert.ok(briefingHasNews(b));
});

test('해결되지 않은 문제는 오래돼도 계속 보고된다', () => {
  // 사흘 전에 실패해서 그대로인 작업은 "새 소식"은 아니지만 여전히 내 문제다.
  const future = new Date(Date.now() + 60_000).toISOString();
  const b = buildBriefing(future);

  assert.equal(b.needsYou.failed.length, 1, '오래된 실패가 사라지면 영영 못 본다');
  assert.equal(b.needsYou.needsReview.length, 1);
  assert.equal(b.done.length, 0, '반면 끝난 일은 그 기간에 새로 끝난 것만 나온다');
});

test('끝낸 일은 마지막으로 본 뒤의 것만 나온다 (이력이 아니라 브리핑)', async () => {
  const ws = '/tmp/brief-b';
  const old = add(ws, '예전에 끝낸 일');
  updateTask(old.id, { status: 'completed' });

  // updatedAt은 밀리초 단위라, 같은 틱에 만들면 두 작업의 시각이 같아진다.
  await sleep(5);
  const cutoff = new Date().toISOString();
  await sleep(5);

  const fresh = add(ws, '방금 끝낸 일');
  updateTask(fresh.id, { status: 'completed' });

  const b = buildBriefing(cutoff);
  assert.deepEqual(
    b.done.map((i) => i.title),
    ['방금 끝낸 일'],
  );

  // since가 없으면(첫 방문) 전부 보여준다.
  assert.equal(buildBriefing(null).done.length, 2);
});

test('막혀 있는 작업은 "기다리는 일" 숫자에서 빠진다', () => {
  const b = buildBriefing(null);
  // /tmp/brief-a의 behind는 막혀 있으므로 대기 수에 들어가면 안 된다.
  assert.equal(b.now.waiting, 0, '오지 않을 순서를 기다리는 것처럼 세면 안 된다');
});
