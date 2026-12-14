import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initWorkspace } from './helpers.js';
import { realProcDeps } from '../src/orchestrator/owner-commands.js';
import { withoutServerSecrets } from '../src/security/secret-env.js';

/** Setup and preview commands run the folder's own scripts, which agents write. */

const VALUE = 'dummy-secret-for-tests';
const NAMES = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PATH'];
const PRINT = `echo "[${NAMES.map((n) => `$${n}`).join('][')}] plain=$AITEAM_PLAIN"`;

async function withSecrets(run: () => Promise<void>): Promise<void> {
  const before = [...NAMES, 'AITEAM_PLAIN'].map((n) => [n, process.env[n]] as const);
  for (const name of NAMES) process.env[name] = VALUE;
  process.env.AITEAM_PLAIN = 'kept';
  try {
    await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('준비 명령에는 서버의 로그인 토큰·API 키·DB 위치가 넘어가지 않는다', () =>
  withSecrets(async () => {
    const result = await realProcDeps.runShell(PRINT, initWorkspace(), 20_000);
    assert.equal(result.code, 0, result.output);
    assert.ok(!result.output.includes(VALUE), result.output);
    assert.match(result.output, /plain=kept/, '다른 환경변수는 그대로');
  }));

test('미리보기 명령에도 넘어가지 않는다', () =>
  withSecrets(async () => {
    const proc = realProcDeps.startShell(PRINT, initWorkspace());
    const deadline = Date.now() + 20_000;
    while (!proc.output().includes('plain=') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await proc.stop();
    assert.match(proc.output(), /plain=kept/);
    assert.ok(!proc.output().includes(VALUE), proc.output());
  }));

test('넘겨받은 env는 그대로 두고 사본에서 뺀다', () => {
  const env = { GITHUB_TOKEN: VALUE, PATH: '/bin' };
  assert.deepEqual(withoutServerSecrets(env), { PATH: '/bin' });
  assert.equal(env.GITHUB_TOKEN, VALUE);
});
