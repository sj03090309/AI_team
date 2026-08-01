import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M15: queueing several jobs from one paste, and fixing the wording of a job
 * that hasn't started yet.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-batch-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-batch-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const workspacePath = initWorkspace();

test('여러 줄을 한 번에 큐에 넣으면 적은 순서대로 들어간다', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks/batch',
    payload: {
      prompts: ['로그인 화면 만들어줘', '오타 고쳐줘', '테스트 추가해줘'],
      workspacePath,
    },
  });

  assert.equal(res.statusCode, 201);
  const tasks = res.json().tasks as Array<{ prompt: string; position: number; status: string }>;
  assert.equal(tasks.length, 3);
  assert.deepEqual(
    tasks.map((t) => t.prompt),
    ['로그인 화면 만들어줘', '오타 고쳐줘', '테스트 추가해줘'],
  );
  // 먼저 적은 줄이 먼저 실행돼야 하므로 큐 순서가 보존돼야 한다.
  assert.ok(tasks[0].position < tasks[1].position);
  assert.ok(tasks[1].position < tasks[2].position);
  assert.ok(tasks.every((t) => t.status === 'pending'));
});

test('빈 줄만 있으면 아무것도 큐에 넣지 않는다', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/tasks/batch',
    payload: { prompts: ['   ', '\t'], workspacePath },
  });
  assert.equal(res.statusCode, 400);
});

test('아직 시작 안 한 일은 내용을 고칠 수 있다', async () => {
  const task = insertTask({
    id: randomUUID(),
    prompt: '오타가 있는 원래 내용',
    preset: 'auto',
    workspacePath,
  });

  const res = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${task.id}`,
    payload: { prompt: '고친 내용' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(getTask(task.id)!.prompt, '고친 내용');
});

test('이미 시작했거나 끝난 일의 내용은 고칠 수 없다 (기록이 결과물과 어긋나면 안 됨)', async () => {
  for (const status of ['running', 'completed', 'failed'] as const) {
    const task = insertTask({
      id: randomUUID(),
      prompt: `${status} 상태의 일`,
      preset: 'auto',
      workspacePath,
    });
    updateTask(task.id, { status });

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/tasks/${task.id}`,
      payload: { prompt: '몰래 바꾼 내용' },
    });

    assert.equal(res.statusCode, 400, `${status}는 거절돼야 한다`);
    assert.equal(getTask(task.id)!.prompt, `${status} 상태의 일`, '내용이 그대로여야 한다');
  }
});

test('정리', async () => {
  await app.close();
});
