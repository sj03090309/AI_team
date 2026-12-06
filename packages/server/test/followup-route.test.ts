import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-followup-route-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, updateTask, listTasksByWorkspace } = await import('../src/db/tasks.js');
const app = Fastify();
registerHttpRoutes(app);
await app.ready();

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), 'aiteam-followup-workspace-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: path });
  return path;
}
function add(path: string, completed = false) {
  const task = insertTask({ id: randomUUID(), prompt: '공개 예시 작업', preset: 'auto', workspacePath: path });
  if (completed) updateTask(task.id, { status: 'completed' });
  return task;
}
function follow(id: string) {
  return app.inject({ method: 'POST', url: `/api/tasks/${id}/follow-up`, payload: { prompt: '다음 기능을 추가해 주세요' } });
}

test('같은 폴더의 마지막 완료 작업에서만 후속 작업을 만들고 중복 전송을 막는다', async () => {
  const path = workspace();
  const parent = add(path, true);
  add(workspace(), true); // A different project must not block this one.
  const created = await follow(parent.id);
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().parentTaskId, parent.id);
  assert.equal(created.json().workspacePath, path);
  const duplicate = await follow(parent.id);
  assert.equal(duplicate.statusCode, 409);
  assert.equal(listTasksByWorkspace(path).length, 2, '중복 후속 작업을 저장하지 않는다');
});

test('입력 폼을 연 뒤 같은 폴더에 새 작업이 생기면 오래된 맥락의 후속 요청을 거부한다', async () => {
  const path = workspace();
  const old = add(path, true);
  add(path);
  const response = await follow(old.id);
  assert.equal(response.statusCode, 409);
  assert.match(response.json().error, /더 최근 작업/);
  assert.equal(listTasksByWorkspace(path).length, 2);
});

test('미완료나 실패 작업을 완료 결과로 간주해서 이어 만들지 않는다', async () => {
  for (const status of ['pending', 'running', 'failed', 'cancelled', 'needs-review'] as const) {
    const path = workspace();
    const parent = add(path);
    updateTask(parent.id, { status });
    const response = await follow(parent.id);
    assert.equal(response.statusCode, 409, status);
    assert.match(response.json().error, /끝난 작업/);
    assert.equal(listTasksByWorkspace(path).length, 1);
  }
});
