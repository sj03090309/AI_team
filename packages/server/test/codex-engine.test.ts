import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M51: Codex as a second engine. Nothing here starts the real Codex binary —
 * the adapter's thread factory is swapped for a scripted one, and the
 * scheduler test runs on the fake engine.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-codex-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
const codexHome = join(dir, 'codex-home');
mkdirSync(codexHome, { recursive: true });
process.env.CODEX_HOME = codexHome;

const codex = await import('../src/engine/codex-agent.js');
const loginStatus = await import('../src/engine/login-status.js');
function setLogin(mode: 'chatgpt' | 'apikey' | 'none'): void {
  loginStatus.setLoginStatusRunnerForTests((_command, args) => args.includes('--json')
    ? { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }), stderr: '' }
    : { status: mode === 'none' ? 1 : 0, stdout: '', stderr: mode === 'chatgpt' ? 'Logged in using ChatGPT' : mode === 'apikey' ? 'Logged in using an API key' : 'Not logged in' });
}
type Settings = Parameters<Parameters<typeof codex.setCodexThreadFactoryForTests>[0] & object>[0];

function scripted(events: object[], seen: Settings[] = []) {
  codex.setCodexThreadFactoryForTests(async (settings) => {
    seen.push(settings);
    return {
      async runStreamed() {
        return {
          events: (async function* () {
            for (const e of events) yield e as never;
          })(),
        };
      },
    };
  });
  return seen;
}

const baseParams = {
  stage: 'backend',
  systemPrompt: '너는 서버 담당이다',
  promptText: '## Task\n덧셈 함수 추가',
  modelId: 'ignored',
  cwd: dir,
  maxTurns: 10,
  runId: 'codex-run',
};

test('성공한 Codex 차례를 Claude 엔진과 같은 결과 모양으로 옮긴다', async () => {
  setLogin('chatgpt');
  const seen = scripted([
    { type: 'thread.started', thread_id: 't1' },
    { type: 'item.completed', item: { type: 'agent_message', text: '파일을 읽겠습니다.' } },
    { type: 'item.completed', item: { type: 'command_execution' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '## 완료\nadd()를 추가했고 테스트가 통과합니다.' } },
    { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, cache_write_input_tokens: 50, output_tokens: 120 } },
  ]);
  const r = await codex.runCodexStage({ ...baseParams, permissionMode: 'acceptEdits', tier: 'opus' });

  assert.equal(r.isError, false);
  assert.match(r.report, /add\(\)를 추가했고/);
  assert.match(r.text, /파일을 읽겠습니다/);
  assert.deepEqual(r.usage, { inputTokens: 200, outputTokens: 120, cacheReadTokens: 800, cacheWriteTokens: 50 });

  const s = seen[0];
  assert.equal(s.sandboxMode, 'workspace-write', '엔지니어는 이 폴더에만 쓸 수 있다');
  assert.equal(s.modelReasoningEffort, 'high', '무거운 구현은 깊게 생각한다');
  assert.equal(s.workingDirectory, dir);
});

test('기획·검토 차례는 읽기 전용 샌드박스에서 돈다', async () => {
  setLogin('chatgpt');
  const seen = scripted([{ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }]);
  await codex.runCodexStage({ ...baseParams, stage: 'pm', permissionMode: 'plan' });
  assert.equal(seen[0].sandboxMode, 'read-only');
  assert.equal(seen[0].modelReasoningEffort, 'medium');
});

test('개인 MCP 설정을 읽지 않고, 비밀값은 Codex에 넘기지 않는다', async () => {
  setLogin('chatgpt');
  process.env.OPENAI_API_KEY = 'sk-should-not-leak';
  process.env.GITHUB_TOKEN = 'ghp-should-not-leak';
  try {
    const seen = scripted([{ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }]);
    await codex.runCodexStage({ ...baseParams, permissionMode: 'acceptEdits' });
    assert.deepEqual(seen[0].disabledMcpServers, [], '개인 설정의 서버 이름도 수집하지 않는다');
    for (const f of ['hooks', 'plugins', 'apps', 'browser_use', 'computer_use', 'memories']) {
      assert.ok(seen[0].disabledFeatures.includes(f), `${f}는 무인 실행에서 꺼져야 한다`);
    }
    for (const k of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY']) {
      assert.equal(seen[0].env[k], undefined, `${k}는 Codex 프로세스에 가면 안 된다`);
    }
    assert.ok(seen[0].env.PATH, '일반 환경은 그대로 간다');
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GITHUB_TOKEN;
  }
});

test('API 키로 로그인된 Codex는 과금이라 아예 돌리지 않는다', async () => {
  setLogin('apikey');
  let started = false;
  codex.setCodexThreadFactoryForTests(async () => {
    started = true;
    throw new Error('should not start');
  });
  const r = await codex.runCodexStage({ ...baseParams, permissionMode: 'acceptEdits' });
  assert.equal(started, false);
  assert.equal(r.authError, true, '로그인 문제로 멈춰야 한다 — 기다린다고 풀리지 않는다');
  assert.match(r.errorDetail ?? '', /API 키/);
  assert.equal((await codex.codexStatus()).ready, false);
});

test('사용량 한도 메시지는 한도 신호로, 리셋 시각은 메시지에서 읽는다', async () => {
  setLogin('chatgpt');
  scripted([
    {
      type: 'turn.failed',
      error: { message: "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 15 minutes." },
    },
  ]);
  const before = Math.floor(Date.now() / 1000);
  const r = await codex.runCodexStage({ ...baseParams, permissionMode: 'acceptEdits' });
  assert.equal(r.rateLimit?.status, 'rejected');
  const delta = (r.rateLimit?.resetsAt ?? 0) - before;
  assert.ok(Math.abs(delta - (2 * 3600 + 15 * 60)) < 5, `리셋까지 ${delta}초`);
});

test('호출마다 제한시간을 줄 수 있다 (정찰처럼 짧은 호출용)', async () => {
  // 실제 로그: "scout" 차례가 90분 제한을 세 번 꽉 채우고 멈췄다. 요약 한 번에
  // 90분은 너무 길다 — 짧은 호출은 자기 제한시간을 넘긴다.
  setLogin('chatgpt');
  codex.setCodexThreadFactoryForTests(async () => ({
    async runStreamed(_input: string, options?: { signal?: AbortSignal }) {
      return {
        events: (async function* () {
          // 응답이 끊긴 채 멈춘 스트림: 중단 신호가 올 때까지 아무것도 안 온다.
          await new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve()));
          throw new Error('aborted');
        })(),
      };
    },
  }));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await codex.runCodexStage({ ...baseParams, stage: 'scout', permissionMode: 'plan', timeoutMs: 30 });
    assert.equal(r.timedOut, true);
    assert.equal(r.isError, true);
  } finally {
    console.warn = warn;
  }
});

test('리셋 시각 읽기: 기간과 시각 두 표현', () => {
  assert.equal(codex.parseCodexResetSeconds('try again in 1 day 2 hours 3 minutes 4 seconds.'), 86400 + 7200 + 180 + 4);
  const now = new Date(2026, 9, 13, 14, 0, 0);
  assert.equal(codex.parseCodexResetSeconds('try again at 3:30 PM', now), 90 * 60);
  assert.equal(codex.parseCodexResetSeconds('try again at 1:00 PM', now), 23 * 3600, '지난 시각이면 다음 날');
  assert.equal(codex.parseCodexResetSeconds('something else'), null);
});

test('알림 항목(예: 훅 설정 경고)은 실패가 아니다', async () => {
  setLogin('chatgpt');
  scripted([
    { type: 'item.completed', item: { type: 'error', message: 'clamping SessionEnd hook timeout to 3s in hooks.json' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'hello.js' } },
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 } },
  ]);
  const r = await codex.runCodexStage({ ...baseParams, permissionMode: 'plan' });
  assert.equal(r.isError, false);
  assert.equal(r.report, 'hello.js');
});

test('로그인 만료 메시지는 로그인 문제로 분류한다', async () => {
  setLogin('chatgpt');
  scripted([{ type: 'error', message: '401 Unauthorized: refresh token has expired' }]);
  const r = await codex.runCodexStage({ ...baseParams, permissionMode: 'acceptEdits' });
  assert.equal(r.authError, true);
  assert.equal(r.rateLimit, null);
});

// --- scheduler / routes / migration ---------------------------------------

process.env.AITEAM_TEST_FAKE_ENGINE = '1';
const { insertTask, getTask, updateTask } = await import('../src/db/tasks.js');
const { updateQuotaState, getQuotaState } = await import('../src/db/quota.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-codex-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd });
  return cwd;
}

test('Codex가 한도에 걸려 쉬는 동안에도 Claude 작업은 돈다 (그 반대도)', async () => {
  updateQuotaState({ sleeping: true, sleepUntil: new Date(Date.now() + 3_600_000).toISOString() }, 'codex');
  assert.equal(getQuotaState('claude').sleeping, false, '각자 다른 줄에 기록된다');

  const codexTask = insertTask({ id: randomUUID(), prompt: 'Codex 일', preset: 'build-fix', workspacePath: initWorkspace(), engine: 'codex' });
  const claudeTask = insertTask({ id: randomUUID(), prompt: 'Claude 일', preset: 'build-fix', workspacePath: initWorkspace(), engine: 'claude' });

  startScheduler();
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && getTask(claudeTask.id)!.status !== 'completed') await sleep(100);
    assert.equal(getTask(claudeTask.id)!.status, 'completed', 'Claude 작업은 끝까지 간다');
    assert.equal(getTask(codexTask.id)!.status, 'pending', 'Codex 작업은 한도가 풀릴 때까지 기다린다');
  } finally {
    stopSchedulerForTests();
    updateQuotaState({ sleeping: false, sleepUntil: null }, 'codex');
  }
});

test('Codex를 고를 수 없는 상태면 작업 등록에서 바로 알려준다', async () => {
  const previousFake = process.env.AITEAM_TEST_FAKE_ENGINE;
  delete process.env.AITEAM_TEST_FAKE_ENGINE;
  try {
  const app = Fastify();
  registerHttpRoutes(app);
  await app.ready();
  const ws = initWorkspace();

  setLogin('none');
  const refused = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', workspacePath: ws, engine: 'codex' } });
  assert.equal(refused.statusCode, 400);
  assert.match(refused.json().error, /codex login/);

  setLogin('chatgpt');
  const ok = await app.inject({ method: 'POST', url: '/api/tasks', payload: { prompt: 'x', workspacePath: ws, engine: 'codex' } });
  assert.equal(ok.statusCode, 201);
  assert.equal(ok.json().engine, 'codex');

  // A follow-up continues on the same engine.
  updateTask(ok.json().id, { status: 'completed' });
  const follow = await app.inject({ method: 'POST', url: `/api/tasks/${ok.json().id}/follow-up`, payload: { prompt: '더' } });
  assert.equal(follow.json().engine, 'codex');

  const engines = await app.inject({ method: 'GET', url: '/api/engines' });
  assert.equal(engines.json().codex.ready, true);
  const quota = await app.inject({ method: 'GET', url: '/api/quota' });
  assert.equal(quota.json().codex.sleeping, false);
  } finally {
    if (previousFake === undefined) delete process.env.AITEAM_TEST_FAKE_ENGINE;
    else process.env.AITEAM_TEST_FAKE_ENGINE = previousFake;
  }
});

test('새 작업에서 엔진을 안 고르면 Claude다 (M59)', () => {
  const t = insertTask({ id: randomUUID(), prompt: '기본', preset: 'auto', workspacePath: dir });
  assert.equal(t.engine, 'claude');
});
