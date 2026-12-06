import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  createTask,
  getBriefing,
  getEngines,
  getRun,
  getTasks,
  removeTask,
  startRun,
} from '../src/api/client';
import { json, stubFetch } from './helpers';

describe('api client', () => {
  test('getTasks fills in missing blockedTaskIds/runs with empty values', async () => {
    stubFetch((url) => (url === '/api/tasks' ? json({ tasks: [{ id: 'a' }] }) : undefined));
    const result = await getTasks();
    assert.deepEqual(result, { tasks: [{ id: 'a' }], blockedTaskIds: [], runs: {} });
  });

  test('getTasks throws on a non-OK response', async () => {
    stubFetch(() => json({}, 500));
    await assert.rejects(getTasks(), /HTTP 500/);
  });

  test('startRun returns a discriminated result instead of throwing', async () => {
    stubFetch(() => json({ runId: 'r1' }, 201));
    assert.deepEqual(await startRun({ task: 'x' }), { ok: true, runId: 'r1' });

    stubFetch(() => json({ error: 'already running' }, 409));
    assert.deepEqual(await startRun({ task: 'x' }), {
      ok: false,
      status: 409,
      conflict: true,
      error: 'already running',
    });

    // A body that isn't JSON still produces a readable error.
    stubFetch(() => new Response('<html>oops</html>', { status: 502 }));
    const r = await startRun({ task: 'x' });
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.error, 'Failed to start run (HTTP 502)');
  });

  test('getRun maps 404 to undefined but throws on other failures', async () => {
    stubFetch(() => json({ error: 'nope' }, 404));
    assert.equal(await getRun('missing'), undefined);
    stubFetch(() => json({}, 500));
    await assert.rejects(getRun('r'), /HTTP 500/);
  });

  test('createTask posts JSON and surfaces the server error message', async () => {
    const calls = stubFetch(() => json({ error: '폴더가 없어요' }, 400));
    await assert.rejects(createTask({ prompt: 'p', workspacePath: '/w' }), /폴더가 없어요/);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { prompt: 'p', workspacePath: '/w' });

    stubFetch(() => new Response('', { status: 503 }));
    await assert.rejects(createTask({ prompt: 'p', workspacePath: '/w' }), /Failed to create task \(HTTP 503\)/);
  });

  test('removeTask treats an already-gone task as success', async () => {
    stubFetch(() => new Response(null, { status: 404 }));
    await removeTask('gone');
    stubFetch(() => json({ error: '실행 중이에요' }, 409));
    await assert.rejects(removeTask('busy'), /실행 중이에요/);
  });

  test('getEngines only asks for a fresh check when told to', async () => {
    const calls = stubFetch(() => json({ claude: { ready: true, reason: null }, codex: { ready: false, reason: 'x' } }));
    await getEngines();
    await getEngines(true);
    assert.deepEqual(calls.map((c) => c.url), ['/api/engines', '/api/engines?refresh=1']);
  });

  test('getBriefing URL-encodes the since timestamp', async () => {
    const calls = stubFetch(() => json({}));
    await getBriefing('2026-12-06T01:02:03+09:00');
    await getBriefing(null);
    assert.equal(calls[0].url, '/api/briefing?since=2026-12-06T01%3A02%3A03%2B09%3A00');
    assert.equal(calls[1].url, '/api/briefing');
  });
});
