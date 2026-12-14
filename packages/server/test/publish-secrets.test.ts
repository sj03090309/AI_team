import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, initWorkspace, useTestDb } from './helpers.js';

/**
 * M62: a PR's title, branch name and body leave the machine too. A secret in the
 * task's words or the lead's review stops the push before anything is sent.
 * The push goes to a local bare repository and the GitHub API is faked.
 */

useTestDb('aiteam-publish-secrets-');
process.env.GITHUB_TOKEN = 'dummy-token-for-tests';

const bare = mkdtempSync(join(tmpdir(), 'aiteam-publish-secrets-remote-'));
git(bare, 'init', '-q', '--bare', '.');
process.env.GIT_CONFIG_COUNT = '1';
process.env.GIT_CONFIG_KEY_0 = `url.${bare}.insteadOf`;
process.env.GIT_CONFIG_VALUE_0 = 'https://x-access-token:dummy-token-for-tests@github.com/owner/repo.git';

const { publishRun } = await import('../src/orchestrator/publish.js');

// Built from pieces so this file never holds anything shaped like a real key.
const BODY = 'Qm7Kd2Rv9TxLp4Wc8Zn3Hf6Js1Gy5Bt0AeUiOhVwXaNrMqPbCkDl';
const KEY = ['AKIA', 'Q7KD2RV9TXLP4WC8'].join('');

test('작업 설명·팀장 리뷰에 비밀값이 있으면 아무것도 보내지 않고, 이유에도 값은 없다', async () => {
  const workspacePath = initWorkspace({ 'a.txt': '1' });
  git(workspacePath, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: string, init?: { method?: string }) => {
    calls++;
    return init?.method === 'POST'
      ? new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/owner/repo/pull/1' }), { status: 201 })
      : new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
  }) as unknown as typeof fetch;
  const publish = (task: string, reviewText: string) => publishRun({ runId: 'r1234567', task, workspacePath, reviewText });
  try {
    for (const [task, review] of [
      [`${KEY} 키로 업로드 붙여줘`, '판정: 승인'],
      // Past the 1500 characters the body quotes: cut in half it would slip through.
      ['업로드 붙여줘', `판정: 승인\n${'가'.repeat(1490)} ${['sk', 'ant', 'api03', BODY].join('-')}`],
    ]) {
      await assert.rejects(publish(task, review), (err: Error) => {
        assert.match(err.message, /비밀값.*올리지 않았어요/);
        assert.ok(!err.message.includes(KEY) && !err.message.includes(BODY.slice(0, 8)), err.message);
        return true;
      });
    }
    assert.equal(git(bare, 'for-each-ref'), '', '원격에 아무것도 올라가지 않았다');
    assert.equal(calls, 0);

    // 공개용 키(AIza)는 막지 않는다.
    assert.equal(await publish(`지도 키 AIza${BODY.slice(0, 35)} 넣어줘`, '판정: 승인'), 'https://github.com/owner/repo/pull/1');
    assert.notEqual(git(bare, 'for-each-ref'), '');
  } finally {
    globalThis.fetch = realFetch;
  }
});
