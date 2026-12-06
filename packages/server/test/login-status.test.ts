import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCodeStatus, officialCodexLoginStatus, parseCodexLoginStatus, setLoginStatusRunnerForTests } from '../src/engine/login-status.js';
import { codexChildEnv, codexStatus } from '../src/engine/codex-agent.js';

afterEach(() => setLoginStatusRunnerForTests(null));

test('Codex 공식 상태의 로그인 방식만 읽고 실패와 알 수 없는 응답은 허용하지 않는다', () => {
  assert.equal(parseCodexLoginStatus({ status: 0, stdout: '', stderr: 'Logged in using ChatGPT' }), 'chatgpt');
  assert.equal(parseCodexLoginStatus({ status: 0, stdout: 'Logged in using an API key - private', stderr: '' }), 'apikey');
  assert.equal(parseCodexLoginStatus({ status: 1, stdout: '', stderr: 'Not logged in' }), 'none');
  assert.equal(parseCodexLoginStatus({ status: null, stdout: '', stderr: '', failed: true }), 'unknown');
  assert.equal(parseCodexLoginStatus({ status: 0, stdout: 'new unsupported status', stderr: '' }), 'unknown');
  assert.equal(parseCodexLoginStatus({ status: 1, stdout: 'Logged in using ChatGPT', stderr: 'failure' }), 'unknown');
});

test('같은 SDK의 공식 login status만 실행하고 비밀 환경과 원본 출력은 돌려주지 않는다', async () => {
  let calls = 0;
  setLoginStatusRunnerForTests((command, args, env) => {
    calls++;
    assert.equal(command, process.execPath);
    assert.deepEqual(args.slice(1), ['login', 'status']);
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'GITHUB_TOKEN']) assert.equal(env[key], undefined);
    return { status: 0, stdout: '', stderr: 'Logged in using ChatGPT\naccount-private@example.test' };
  });
  const env = codexChildEnv({ ...process.env, OPENAI_API_KEY: 'never-send', CODEX_ACCESS_TOKEN: 'never-send', CLAUDE_CODE_OAUTH_TOKEN: 'never-send' });
  assert.equal(await officialCodexLoginStatus(env), 'chatgpt');
  assert.equal(await officialCodexLoginStatus(env), 'chatgpt');
  assert.equal(calls, 1, '짧은 캐시로 중복 CLI 실행을 합친다');
  const status = await codexStatus();
  assert.equal(status.ready, true);
  assert.doesNotMatch(JSON.stringify(status), /account-private/);
  await officialCodexLoginStatus(env, true);
  assert.equal(calls, 2, '다시 확인은 캐시를 건너뛴다');
});

test('확인되지 않은 Codex 로그인은 연결됨으로 표시하지 않는다', async () => {
  setLoginStatusRunnerForTests(() => ({ status: null, stdout: '', stderr: '', failed: true }));
  const status = await codexStatus();
  assert.equal(status.ready, false);
  assert.equal(status.login, 'unknown');
  assert.match(status.reason ?? '', /확인하지 못했어요/);
});

test('Claude Code는 공식 auth status의 구독 로그인을 확인해야 사용 준비가 된다', async () => {
  setLoginStatusRunnerForTests((_command, args, env) => {
    assert.deepEqual(args, ['auth', 'status', '--json']);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'private@example.test' }), stderr: '' };
  });
  const status = await claudeCodeStatus();
  assert.equal(status.ready, true);
  assert.equal(status.login, 'subscription');
  assert.doesNotMatch(JSON.stringify(status), /private@example/);
});

test('Claude Code API 결제와 미로그인, 상태 확인 실패를 구분한다', async () => {
  setLoginStatusRunnerForTests(() => ({ status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' }), stderr: '' }));
  assert.equal((await claudeCodeStatus()).login, 'apikey');
  assert.equal((await claudeCodeStatus()).ready, false);
  setLoginStatusRunnerForTests(() => ({ status: 1, stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }), stderr: '' }));
  assert.equal((await claudeCodeStatus()).login, 'none');
  setLoginStatusRunnerForTests(() => ({ status: null, stdout: '', stderr: '', failed: true }));
  assert.equal((await claudeCodeStatus()).login, 'unknown');
  assert.equal((await claudeCodeStatus()).ready, false);
});
