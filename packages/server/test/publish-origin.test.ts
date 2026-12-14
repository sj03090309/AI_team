import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, initWorkspace, useTestDb } from './helpers.js';

/**
 * The work must go where the folder pointed when the run began: a changed
 * `origin` must not send code, or a merge, to another repository. The push goes
 * to a local bare repository and the GitHub API is faked.
 */

const dir = useTestDb('aiteam-publish-origin-', { fakeEngine: true });
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';
process.env.AITEAM_TEST_GITHUB_GIT_URL = join(dir, 'no-such-remote');

const bare = mkdtempSync(join(tmpdir(), 'aiteam-publish-origin-remote-'));
git(bare, 'init', '-q', '--bare', '.');
process.env.GIT_CONFIG_COUNT = '2';
process.env.GIT_CONFIG_KEY_0 = `url.${bare}.insteadOf`;
process.env.GIT_CONFIG_VALUE_0 = 'https://x-access-token:dummy-token-for-tests@github.com/Owner/Repo.git';
// Every other address is a closed local port: nothing here reaches github.com.
process.env.GIT_CONFIG_KEY_1 = 'http.proxy';
process.env.GIT_CONFIG_VALUE_1 = 'http://127.0.0.1:9';

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { publishRun, PublishBlockedError } = await import('../src/orchestrator/publish.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRunOrigin, setRunOrigin } = await import('../src/db/run-stages.js');
const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { updateRunPr } = await import('../src/db/runs.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

function workspace(origin: string): string {
  const cwd = initWorkspace({ 'a.txt': '1' });
  git(cwd, 'remote', 'add', 'origin', origin);
  return cwd;
}

/** Records every GitHub API call and answers it. */
async function fakeGitHub(run: (calls: string[]) => Promise<void>): Promise<void> {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (method === 'POST') return new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/Owner/Repo/pull/1' }), { status: 201 });
    if (method === 'GET') return new Response(JSON.stringify({ default_branch: 'main', merged: true }), { status: 200 });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test('실행을 시작할 때 저장소를 적어 둔다', async () => {
  const cwd = workspace('https://github.com/owner/repo.git');
  const run = createRun({ task: '저장소 기록', preset, tokenBudget: 200_000 });
  await fakeGitHub(async () => {
    await runPipeline({ runId: run.id, task: '저장소 기록', preset, workspacePath: cwd });
  });
  assert.equal(getRunOrigin(run.id), 'owner/repo');
});

test('시작한 뒤 origin이 다른 저장소로 바뀌면 올리지 않는다', async () => {
  const cwd = workspace('https://github.com/someone-else/repo.git');
  const runId = randomUUID();
  setRunOrigin(runId, 'Owner/Repo');
  await fakeGitHub(async (calls) => {
    await assert.rejects(
      publishRun({ runId, task: '업로드', workspacePath: cwd, reviewText: '판정: 승인' }),
      (err: Error) => err instanceof PublishBlockedError && /Owner\/Repo.*someone-else\/repo/.test(err.message),
    );
    assert.deepEqual(calls, []);
  });
  assert.equal(git(bare, 'for-each-ref'), '', '아무것도 올라가지 않았다');

  git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/Owner/Repo.git');
  setRunOrigin(runId, 'someone-else/repo'); // the first value stays
  await fakeGitHub(async () => {
    assert.equal(await publishRun({ runId, task: '업로드', workspacePath: cwd, reviewText: '판정: 승인' }), 'https://github.com/Owner/Repo/pull/1');
  });
});

test('반영 버튼은 지금 origin이 아니라 PR이 열린 저장소를 합친다', async () => {
  const cwd = workspace('https://github.com/someone-else/repo.git');
  const app = Fastify();
  registerHttpRoutes(app);
  await app.ready();
  const task = insertTask({ id: randomUUID(), prompt: '반영', preset: 'auto', workspacePath: cwd });
  const run = createRun({ task: '반영', preset, tokenBudget: 1000 });
  updateTask(task.id, { runId: run.id, status: 'completed' });
  updateRunPr(run.id, { number: 7, url: 'https://github.com/owner/repo/pull/7', branch: 'aiteam/x-1234567' });

  await fakeGitHub(async (calls) => {
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/merge` });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(calls.length > 0);
    assert.ok(calls.every((c) => /\/repos\/owner\/repo(\/|$)/.test(c)), calls.join(', '));
  });
  await app.close();
});
