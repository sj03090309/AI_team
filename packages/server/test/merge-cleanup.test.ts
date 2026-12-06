import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * M49: a PR that GitHub already marked merged (its commits landed through
 * another PR) still gets its aiteam/... branch removed. That path used to
 * record the merge and return before the cleanup, leaving the branch behind.
 *
 * No network: global fetch is replaced, and the token is a dummy set before
 * config.js reads it.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-merge-cleanup-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';
// M59-E: the merge route then pulls into the folder — from here, never from GitHub.
process.env.AITEAM_TEST_GITHUB_GIT_URL = join(dir, 'no-such-remote');

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { insertTask, updateTask } = await import('../src/db/tasks.js');
const { getRun, updateRunPr } = await import('../src/db/runs.js');
const { createRun } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

test('GitHub가 이미 합친 것으로 본 PR도 작업 가지를 지운다', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-merge-cleanup-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd });

  const task = insertTask({ id: randomUUID(), prompt: '가지 정리', preset: 'auto', workspacePath: cwd });
  const run = createRun({ task: '가지 정리', preset: resolvePreset('build-fix')!, tokenBudget: 1000 });
  updateTask(task.id, { runId: run.id, status: 'completed' });
  updateRunPr(run.id, { number: 4, url: 'https://github.com/owner/repo/pull/4', branch: 'aiteam/x-b103d31' });

  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ merged: true }), { status: 200 });
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  try {
    const res = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/merge` });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().alreadyMerged, true);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.ok(getRun(run.id)!.prMergedAt, '합쳐진 것으로 기록된다');
  assert.ok(
    calls.some((c) => c.startsWith('DELETE') && c.includes('/git/refs/heads/aiteam/x-b103d31')),
    `작업 가지를 지워야 한다 (호출: ${calls.join(', ')})`,
  );
  assert.ok(!calls.some((c) => c.startsWith('PUT')), '이미 합쳐진 PR을 다시 합치려 하면 안 된다');
});
