import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M19: the assistant proposes; the owner commits.
 *
 * The parser is the safety-critical half. A proposal that half-parses becomes
 * a button that queues the wrong thing into the wrong folder — and queueing a
 * task means unattended code execution on this machine. So anything that
 * doesn't match exactly is dropped rather than guessed at.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-assistant-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

const { parseActions, buildAssistantContext, askAssistant } = await import(
  '../src/assistant/index.js'
);
const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { updateQuotaState } = await import('../src/db/quota.js');

test('실행 제안을 버튼으로 뽑아내고, 산문에서는 지운다', () => {
  const { text, actions } = parseActions(
    [
      '3단계는 예산을 5배 넘겨서 멈췄어요.',
      '다시 시도하면 예산을 더 주고 이어서 합니다.',
      '- [실행] 다시 시도 :: task-abc-123',
    ].join('\n'),
  );

  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'retry');
  assert.equal(actions[0].taskId, 'task-abc-123');
  assert.doesNotMatch(text, /\[실행\]/, '지시 줄이 사람에게 그대로 보이면 안 된다');
  assert.match(text, /예산을 5배/);
});

test('새 작업 제안은 폴더와 시킬 내용을 함께 들고 온다', () => {
  const { actions } = parseActions(
    '- [실행] 새 작업 :: /Users/me/calendar :: 일정에 알림 기능을 추가해줘. 시간이 되면 알림이 뜨게.',
  );
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'queue');
  assert.equal(actions[0].workspacePath, '/Users/me/calendar');
  assert.match(actions[0].prompt ?? '', /알림 기능/);
  assert.match(actions[0].label, /calendar/, '버튼에 어느 폴더인지 보여야 한다');
});

test('형식이 어긋나면 버튼을 만들지 않는다 (엉뚱한 곳에 일을 넣는 것보다 낫다)', () => {
  const bad = [
    '- [실행] 새 작업 :: 캘린더 폴더 :: 알림 추가', // 절대경로가 아니다
    '- [실행] 새 작업 :: /Users/me/app', // 시킬 내용이 없다
    '- [실행] 알 수 없는 동작 :: 무언가',
    '새 작업 :: /Users/me/app :: 뭔가 해줘', // 태그가 없다
  ].join('\n');
  assert.equal(parseActions(bad).actions.length, 0);
});

test('제안은 최대 4개까지만 (한 번에 쏟아내지 않는다)', () => {
  const many = Array.from(
    { length: 9 },
    (_, i) => `- [실행] 새 작업 :: /Users/me/app :: 작업 ${i}`,
  ).join('\n');
  assert.equal(parseActions(many).actions.length, 4);
});

test('컨텍스트에 큐 상태와 멈춘 이유가 들어간다', () => {
  const t = insertTask({
    id: randomUUID(),
    prompt: '로그인 기능 만들어줘',
    preset: 'build-fix',
    workspacePath: '/tmp/ctx-proj',
  });
  updateTask(t.id, { status: 'failed' });

  const ctx = buildAssistantContext();
  assert.match(ctx, /로그인 기능 만들어줘/, '무슨 작업인지 알아야 답할 수 있다');
  assert.match(ctx, /failed/);
  assert.match(ctx, /ctx-proj/, '어느 폴더인지도 필요하다');
  assert.match(ctx, new RegExp(t.id), '다시 시도를 제안하려면 id를 봐야 한다');
});

test('사용량을 다 쓴 상태에서는 모델을 부르지 않고 그대로 답한다', async () => {
  updateQuotaState({
    sleeping: true,
    sleepUntil: new Date(Date.now() + 3_600_000).toISOString(),
  });

  const reply = await askAssistant('지금 상황 어때?', []);
  assert.equal(reply.offline, true, '한도가 없을 때 굳이 호출해서 실패할 이유가 없다');
  assert.match(reply.text, /사용량/);
  assert.equal(reply.actions.length, 0);

  updateQuotaState({ sleeping: false, sleepUntil: null });
});
