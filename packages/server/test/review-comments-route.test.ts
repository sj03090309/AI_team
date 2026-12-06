import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-review-route-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
// Accepting a 봐주세요 parent would try to open a PR with a real token.
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, updateTask, getTask, listTasksByWorkspace } = await import('../src/db/tasks.js');
const { insertRun } = await import('../src/db/runs.js');
const { insertArtifact } = await import('../src/db/artifacts.js');
const { REVIEW_COMMENTS_HEADING } = await import('@aiteam/shared');
const app = Fastify();
registerHttpRoutes(app);
await app.ready();

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), 'aiteam-review-workspace-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: path });
  return path;
}

/** A task whose run changed `files` across a backend diff and a later rework. */
function reviewed(status: 'completed' | 'needs-review' | 'running' | 'failed' | 'pending' = 'completed', path = workspace()) {
  const runId = randomUUID();
  insertRun({ id: runId, preset: 'auto', task: '할 일 앱', tokenBudget: 1000, costBudgetUsd: 0 });
  insertArtifact({
    id: randomUUID(),
    runId,
    type: 'diff',
    producedBy: 'backend',
    parentIds: [],
    payload: { summary: '만들었어요', baseSha: 'a', commitSha: 'b', filesChanged: ['src/api.ts', 'src/db.ts'], patch: '' },
  });
  insertArtifact({
    id: randomUUID(),
    runId,
    type: 'rework',
    producedBy: 'backend',
    parentIds: [],
    payload: { summary: '고쳤어요', baseSha: 'b', commitSha: 'c', filesChanged: ['web/App.tsx'], patch: '' },
  });
  insertArtifact({
    id: randomUUID(),
    runId,
    type: 'review',
    producedBy: 'techlead',
    parentIds: [],
    payload: { summary: '조건부 승인 — 이름이 헷갈려요.' },
  });
  const task = insertTask({ id: randomUUID(), title: '할 일 앱', prompt: '할 일 앱을 만들어 주세요', preset: 'auto', workspacePath: path });
  updateTask(task.id, { status, runId });
  return { ...getTask(task.id)!, path };
}

const comment = (over: Record<string, unknown> = {}) => ({
  file: 'src/api.ts',
  line: 42,
  side: 'new',
  lineText: '  const x = load();',
  text: '변수 이름을 더 알아보기 쉽게 바꿔 주세요',
  ...over,
});

function send(id: string, payload: unknown) {
  return app.inject({ method: 'POST', url: `/api/tasks/${id}/review-comments`, payload: payload as object });
}

test('완료된 작업의 코멘트로 후속 작업을 만들고, 이어서 작업과 같은 맥락에 코멘트를 줄마다 적는다', async () => {
  const parent = reviewed('completed');
  const res = await send(parent.id, {
    comments: [
      comment({ file: 'web/App.tsx', line: 7, lineText: 'return <div/>', text: '버튼을 하나 더' }),
      comment(),
      comment({ line: 3, side: 'old', lineText: 'old()', text: '이 줄은 되살려 주세요' }),
    ],
    note: '전체적으로 이름을 정리해 주세요',
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json();
  assert.equal(body.acceptedParent, false);
  assert.equal(body.task.parentTaskId, parent.id);
  assert.equal(body.task.workspacePath, parent.path);
  assert.equal(body.task.preset, 'auto');
  assert.equal(body.task.engine, parent.engine);
  assert.match(body.task.title, /리뷰 코멘트 3개/);

  const prompt: string = body.task.prompt;
  // Same preamble as POST /follow-up (buildFollowUpPrompt).
  assert.match(prompt, /## 이어서 하는 작업입니다/);
  assert.match(prompt, /### 이전 작업이 만든 파일\n- src\/api\.ts\n- src\/db\.ts\n- web\/App\.tsx/);
  assert.match(prompt, /### 이전 작업의 마지막 검토 의견\n조건부 승인/);
  assert.ok(prompt.includes(REVIEW_COMMENTS_HEADING));
  assert.ok(prompt.includes('- web/App.tsx:7 `return <div/>` → 버튼을 하나 더'));
  assert.ok(prompt.includes('- src/api.ts:3 (지운 줄) `old()` → 이 줄은 되살려 주세요'));
  assert.ok(prompt.includes('- src/api.ts:42 `const x = load();` → 변수 이름을 더 알아보기 쉽게 바꿔 주세요'));
  // Grouped by file in first-commented order, then by line.
  assert.ok(prompt.indexOf('web/App.tsx:7') < prompt.indexOf('src/api.ts:3'));
  assert.ok(prompt.indexOf('src/api.ts:3') < prompt.indexOf('src/api.ts:42'));
  assert.match(prompt, /### 오너의 전체 메모\n전체적으로 이름을 정리해 주세요/);

  assert.equal(getTask(parent.id)!.status, 'completed');
  // A second click meets the newer-task guard instead of queueing twice.
  const again = await send(parent.id, { comments: [comment()] });
  assert.equal(again.statusCode, 409);
  assert.match(again.json().error, /더 최근 작업/);
  assert.equal(listTasksByWorkspace(parent.path).length, 2);
});

test('봐주세요 작업은 오너가 검토한 것으로 보고 완료로 바꾼 뒤 후속 작업을 만든다', async () => {
  const parent = reviewed('needs-review');
  const res = await send(parent.id, { comments: [comment()] });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().acceptedParent, true);
  assert.equal(res.json().prUrl, null);
  assert.equal(getTask(parent.id)!.status, 'completed');
  assert.equal(listTasksByWorkspace(parent.path).length, 2);
});

test('끝나지 않았거나 실패한 작업에는 코멘트로 다시 시키지 않는다', async () => {
  for (const status of ['pending', 'running', 'failed'] as const) {
    const parent = reviewed(status);
    const res = await send(parent.id, { comments: [comment()] });
    assert.equal(res.statusCode, 409, status);
    assert.match(res.json().error, /끝났거나 봐달라고 한/);
    assert.equal(getTask(parent.id)!.status, status);
    assert.equal(listTasksByWorkspace(parent.path).length, 1);
  }
});

test('같은 폴더에 더 최근 작업이 있으면 거부하고, 봐주세요 상태도 건드리지 않는다', async () => {
  const parent = reviewed('needs-review');
  insertTask({ id: randomUUID(), prompt: '다른 일', preset: 'auto', workspacePath: parent.path });
  const res = await send(parent.id, { comments: [comment()] });
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /더 최근 작업/);
  assert.equal(getTask(parent.id)!.status, 'needs-review');
});

test('입력 검증: 바뀐 파일이 아니거나, 비었거나, 너무 많거나 길면 한국어로 거부한다', async () => {
  const parent = reviewed('completed');
  const cases: Array<[unknown, RegExp]> = [
    [{ comments: [comment({ file: 'src/secret.ts' })] }, /바뀐 파일이 아니에요/],
    [{ comments: [] }, /하나 이상/],
    [{ comments: Array.from({ length: 51 }, (_, i) => comment({ line: i + 1 })) }, /50개까지/],
    [{ comments: [comment({ text: 'ㄱ'.repeat(1001) })] }, /1000자까지/],
    [{ comments: [comment({ text: '   ' })] }, /비어 있어요/],
    [{ comments: [comment({ side: 'left' })] }, /형식이 올바르지 않아요/],
    [{ comments: [comment({ line: 0 })] }, /형식이 올바르지 않아요/],
    [{}, /형식이 올바르지 않아요/],
  ];
  for (const [payload, error] of cases) {
    const res = await send(parent.id, payload);
    assert.equal(res.statusCode, 400, JSON.stringify(payload).slice(0, 80));
    assert.match(res.json().error, error);
  }
  // Exactly at the limits is fine.
  const ok = await send(parent.id, {
    comments: Array.from({ length: 50 }, (_, i) => comment({ line: i + 1, text: 'ㄱ'.repeat(1000) })),
  });
  assert.equal(ok.statusCode, 201, ok.body);
});

test('바뀐 코드가 없는 작업이나 없는 작업은 거부한다', async () => {
  const path = workspace();
  const bare = insertTask({ id: randomUUID(), prompt: '설명만', preset: 'auto', workspacePath: path });
  updateTask(bare.id, { status: 'completed' });
  const none = await send(bare.id, { comments: [comment()] });
  assert.equal(none.statusCode, 409);
  assert.match(none.json().error, /바뀐 코드가 없어서/);

  const missing = await send('no-such-task', { comments: [comment()] });
  assert.equal(missing.statusCode, 404);
});

test('기존 이어서 작업과 이대로 받아들이기도 그대로 동작한다', async () => {
  const done = reviewed('completed');
  const fu = await app.inject({ method: 'POST', url: `/api/tasks/${done.id}/follow-up`, payload: { prompt: '알림도 넣어 주세요' } });
  assert.equal(fu.statusCode, 201);
  assert.match(fu.json().prompt, /## 이번에 추가로 해야 할 일\n알림도 넣어 주세요/);

  const pending = reviewed('needs-review');
  const acc = await app.inject({ method: 'POST', url: `/api/tasks/${pending.id}/accept` });
  assert.equal(acc.statusCode, 200);
  assert.deepEqual(acc.json(), { accepted: true, prUrl: null, publishError: null });
  assert.equal(getTask(pending.id)!.status, 'completed');
});

test('followUpTitleBase: an untitled parent is named by the start of its request', async () => {
  const { followUpTitleBase } = await import('../src/http/routes/tasks.js');
  const base = { title: '', prompt: '할 일 목록에 마감일 표시 추가\n세부 내용' } as Parameters<typeof followUpTitleBase>[0];
  assert.equal(followUpTitleBase(base), '할 일 목록에 마감일 표시 추가');
  assert.equal(followUpTitleBase({ ...base, title: '할 일 앱' }), '할 일 앱');
  assert.equal(followUpTitleBase({ ...base, prompt: 'ㄱ'.repeat(60) }), `${'ㄱ'.repeat(40)}…`);
  assert.equal(followUpTitleBase({ ...base, prompt: '   ' }), '이전 작업');
});
