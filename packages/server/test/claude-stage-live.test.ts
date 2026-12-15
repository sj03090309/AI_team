import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WsEvent } from '@aiteam/shared';
import type { McpServerConfig, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * M59: a Claude stage in streaming-input mode, played against a scripted
 * stand-in for the SDK's query() — no CLI, no tokens. What it pins: the prompt
 * goes in as the first message, a note sent while the stage works goes into
 * the same session, the input closes when a turn ends with nothing queued
 * (or the session would never end), usage adds up over turns, and cancel,
 * the time limit, the overage interrupt and auth errors still behave.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-claude-live-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
delete process.env.AITEAM_TEST_FAKE_ENGINE;

const { runClaudeStage, runEnvironmentNote } = await import('../src/engine/claude-agent.js');
const { cancelRun } = await import('../src/engine/cancellation.js');
const { deliverSteerNow, hasLiveSteer } = await import('../src/engine/stage-input.js');
const { insertSteerNote, listSteerNotes } = await import('../src/db/steer.js');
const { listQuestionsByRun } = await import('../src/db/questions.js');
const { ASK_TOOL_ID } = await import('../src/engine/ask-owner.js');
type AskSession = import('../src/engine/ask-owner.js').AskSession;

// --- a scripted SDK session --------------------------------------------------

class FakeSession {
  options: Options | undefined;
  readonly received: SDKUserMessage[] = [];
  interrupts = 0;
  inputEnded = false;
  askSession: AskSession | undefined;
  private out: Array<SDKMessage | Error | null> = [];
  private wake: (() => void) | null = null;
  private inputEndWaiters: Array<() => void> = [];
  private receivedWaiters: Array<() => void> = [];
  /** What interrupt() does — by default the CLI answers with an error result and ends. */
  onInterrupt: () => void = () => {
    this.emit(result({ subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] }));
    this.end();
  };

  readonly deps = {
    query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      this.options = options;
      void (async () => {
        for await (const m of prompt) {
          this.received.push(m);
          this.receivedWaiters.splice(0).forEach((w) => w());
        }
        this.inputEnded = true;
        this.inputEndWaiters.splice(0).forEach((w) => w());
      })();
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this;
      return {
        async interrupt() {
          self.interrupts += 1;
          self.onInterrupt();
          return undefined;
        },
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (self.out.length > 0) {
              const next = self.out.shift()!;
              if (next === null) return;
              if (next instanceof Error) throw next;
              yield next;
            }
            await new Promise<void>((r) => {
              self.wake = r;
            });
          }
        },
      };
    },
    loginStatus: async () => ({ ready: true, reason: null }),
    askServer: (session: AskSession) => {
      this.askSession = session;
      return { type: 'sdk', name: 'aiteam', instance: {} } as unknown as McpServerConfig;
    },
  };

  emit(message: SDKMessage | Error): void {
    this.out.push(message);
    this.flush();
  }
  end(): void {
    this.out.push(null);
    this.flush();
  }
  private flush(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
  }
  waitInputEnd(): Promise<void> {
    return this.inputEnded ? Promise.resolve() : new Promise((r) => this.inputEndWaiters.push(r));
  }
  async waitReceived(n: number): Promise<void> {
    while (this.received.length < n) await new Promise<void>((r) => this.receivedWaiters.push(r));
  }
}

function assistant(text: string): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as unknown as SDKMessage;
}

function result(over: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    stop_reason: null,
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    modelUsage: {},
    permission_denials: [],
    queued_turn_count: 0,
    uuid: 'u',
    session_id: 's',
    ...over,
  } as unknown as SDKMessage;
}

const textOf = (m: SDKUserMessage): string => {
  const content = m.message.content;
  if (typeof content === 'string') return content;
  return content.map((b) => ('text' in b ? b.text : '')).join('');
};

let n = 0;
function stageParams(over: Record<string, unknown> = {}) {
  n += 1;
  const events: WsEvent[] = [];
  return {
    events,
    params: {
      stage: 'backend',
      systemPrompt: 'SYSTEM',
      promptText: '할 일: 버튼 만들기',
      modelId: 'claude-sonnet-test',
      cwd: dir,
      maxTurns: 5,
      runId: `live-run-${n}`,
      role: 'backend',
      engine: 'claude' as const,
      onEvent: (e: WsEvent) => events.push(e),
      ...over,
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

// --- the stream itself -----------------------------------------------------------

test('프롬프트가 첫 메시지로 들어가고, 할 일 없이 턴이 끝나면 입력을 닫아 세션이 끝난다', async () => {
  const s = new FakeSession();
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  assert.equal(textOf(s.received[0]), '할 일: 버튼 만들기');
  assert.equal(s.received[0].priority, undefined, '첫 프롬프트는 예전과 같은 모양');
  assert.equal(s.inputEnded, false, '결과 전에는 입력이 열려 있다');

  s.emit(assistant('먼저 파일을 읽겠습니다.'));
  s.emit(assistant('## 보고\n버튼을 만들었어요'));
  s.emit(result({ result: '## 보고\n버튼을 만들었어요' }));
  await s.waitInputEnd();
  s.end();

  const r = await running;
  assert.equal(r.isError, false);
  assert.equal(r.text, '먼저 파일을 읽겠습니다.\n\n## 보고\n버튼을 만들었어요', 'SDK 결과가 마지막 메시지를 반복해도 한 번만');
  assert.deepEqual(r.usage, { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40 });
  assert.equal(hasLiveSteer(params.runId), false, '끝난 단계는 메모를 받지 않는다');
});

test('일하는 중에 온 메모는 같은 세션에 바로 들어가고, 이 단계가 받은 것으로 기록된다', async () => {
  const s = new FakeSession();
  const { params, events } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  s.emit(assistant('작업 중'));
  await tick();

  const note = insertSteerNote(params.runId, '버튼 색은 초록으로 해 주세요');
  assert.equal(deliverSteerNow(params.runId), 1);
  await s.waitReceived(2);
  const live = s.received[1];
  assert.match(textOf(live), /버튼 색은 초록으로/);
  assert.match(textOf(live), /사장님이 실행 중에 덧붙인 지시/);
  assert.equal(live.priority, 'next', '돌고 있는 턴에 끼워 넣는다');
  assert.equal(live.client_composed, true, '사장님 글은 @파일·슬래시 명령으로 해석하지 않는다');

  const [stored] = listSteerNotes(params.runId);
  assert.equal(stored.id, note.id);
  assert.equal(stored.consumedStage, 'backend');
  assert.equal(stored.consumedLive, true);
  assert.deepEqual(
    events.filter((e) => e.type === 'steer-consumed'),
    [{ type: 'steer-consumed', runId: params.runId, noteId: note.id, stage: 'backend', live: true }],
  );

  s.emit(result({ result: '' }));
  await s.waitInputEnd();
  s.end();
  await running;

  // After the stage: a note waits for the next one, as before.
  const later = insertSteerNote(params.runId, '다음 단계에서 봐 주세요');
  assert.equal(deliverSteerNow(params.runId), 0);
  assert.equal(listSteerNotes(params.runId).find((x) => x.id === later.id)?.consumedAt, null);
});

test('프롬프트를 만든 뒤 세션이 열리기 전에 온 메모도 시작하자마자 들어간다', async () => {
  const s = new FakeSession();
  const { params } = stageParams();
  insertSteerNote(params.runId, '그 사이에 보낸 메모');
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(2);
  assert.match(textOf(s.received[1]), /그 사이에 보낸 메모/);
  s.emit(result());
  await s.waitInputEnd();
  s.end();
  await running;
});

test('메모가 따로 턴을 만들면(대기 중인 턴 1개) 결과를 두 번 받고, 사용량은 더하고 비용은 마지막 값', async () => {
  const s = new FakeSession();
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  s.emit(assistant('첫 보고'));
  s.emit(result({ result: '첫 보고', queued_turn_count: 1, total_cost_usd: 0.5 }));
  await tick();
  assert.equal(s.inputEnded, false, '다음 턴이 남아 있으면 입력을 닫지 않는다');
  s.emit(assistant('메모 반영했어요'));
  s.emit(result({ result: '메모 반영했어요', queued_turn_count: 0, total_cost_usd: 0.9 }));
  await s.waitInputEnd();
  s.end();

  const r = await running;
  assert.equal(r.text, '첫 보고\n\n메모 반영했어요');
  assert.deepEqual(r.usage, { inputTokens: 20, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 80 });
  assert.equal(r.totalCostUsd, 0.9, '비용은 누적값이라 마지막 결과만 읽는다');
});

// --- what the session is given --------------------------------------------------

test('실행 단계는 ask_owner를 받고, 따로 부르는 호출(비서·공부)은 예전 그대로 무인 안내', async () => {
  const s = new FakeSession();
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  const opts = s.options!;
  assert.ok(opts.mcpServers && 'aiteam' in opts.mcpServers, 'ask_owner 서버');
  assert.match(String(opts.systemPrompt), /ask_owner/);
  assert.doesNotMatch(String(opts.systemPrompt), /nobody can answer questions/);
  assert.equal(opts.settingSources?.length, 0);
  const guard = opts.canUseTool!;
  const sig = { signal: new AbortController().signal } as Parameters<typeof guard>[2];
  assert.equal((await guard(ASK_TOOL_ID, { question: 'q' }, sig)).behavior, 'allow');
  assert.equal((await guard('mcp__other__run', {}, sig)).behavior, 'deny', '다른 MCP 도구는 여전히 막힌다');
  assert.equal((await guard('Bash', { command: 'curl http://x' }, sig)).behavior, 'deny');
  s.emit(result());
  await s.waitInputEnd();
  s.end();
  await running;

  const side = new FakeSession();
  const { params: sideParams } = stageParams({ role: undefined, stage: 'assistant' });
  const sideRun = runClaudeStage(sideParams, side.deps);
  await side.waitReceived(1);
  assert.equal(side.options!.mcpServers, undefined);
  assert.match(String(side.options!.systemPrompt), /nobody can answer questions/);
  assert.equal(deliverSteerNow(sideParams.runId), 0, '따로 부르는 호출에는 메모 통로가 없다');
  side.emit(result());
  await side.waitInputEnd();
  side.end();
  await sideRun;
});

test('AITEAM_ASK_OWNER=0이면 질문 도구 없이 메모만 받는다', async () => {
  process.env.AITEAM_ASK_OWNER = '0';
  try {
    const s = new FakeSession();
    const { params } = stageParams();
    const running = runClaudeStage(params, s.deps);
    await s.waitReceived(1);
    assert.equal(s.options!.mcpServers, undefined);
    assert.match(String(s.options!.systemPrompt), /nobody can answer questions/);
    assert.match(String(s.options!.systemPrompt), /send you a note while you work/);
    s.emit(result());
    await s.waitInputEnd();
    s.end();
    await running;
  } finally {
    delete process.env.AITEAM_ASK_OWNER;
  }
});

test('안내문: 옵션 없이는 예전 무인 안내 그대로', () => {
  const plain = runEnvironmentNote();
  assert.match(plain, /^## Run environment\n- Unattended run: nobody can answer questions\./);
  assert.match(plain, /MCP servers \(including ContextOS\) are NOT available/);
  assert.match(plain, /한국어로 답하세요/);
  const asking = runEnvironmentNote({ liveNotes: true, askWait: 300_000 });
  assert.match(asking, /ask_owner/);
  assert.match(asking, /5분/);
  assert.match(asking, /At most 2 per stage/);
});

// --- stopping ----------------------------------------------------------------------

test('취소: 입력을 닫고, 기다리던 질문을 거두고, 세션을 멈춘다 — 결과는 cancelled', async () => {
  process.env.AITEAM_ASK_WAIT_SEC = '30';
  try {
    const s = new FakeSession();
    const { params, events } = stageParams();
    const running = runClaudeStage(params, s.deps);
    await s.waitReceived(1);
    const asked = s.askSession!.ask({ question: '어느 쪽?', defaultAnswer: 'A' });
    await tick();
    assert.equal(listQuestionsByRun(params.runId)[0].status, 'open');

    assert.equal(cancelRun(params.runId), true);
    assert.deepEqual(await asked, { kind: 'cancelled' });
    const r = await running;
    assert.equal(s.interrupts, 1);
    assert.equal(s.inputEnded, true);
    assert.equal(r.cancelled, true);
    assert.equal(listQuestionsByRun(params.runId)[0].status, 'cancelled');
    assert.ok(events.some((e) => e.type === 'question-resolved' && e.question.status === 'cancelled'));
  } finally {
    delete process.env.AITEAM_ASK_WAIT_SEC;
  }
});

test('시간 제한: 넘으면 멈추고 timedOut — 질문에 답을 기다리는 동안은 시계가 멈춘다', async () => {
  // No question: 150ms limit fires.
  const plain = new FakeSession();
  const { params: p1 } = stageParams({ timeoutMs: 150 });
  const r1 = await (async () => {
    const running = runClaudeStage(p1, plain.deps);
    await plain.waitReceived(1);
    return running;
  })();
  assert.equal(plain.interrupts, 1);
  assert.equal(r1.timedOut, true);
  assert.equal(r1.isError, true);

  // A question waits 400ms, longer than the 150ms limit: the limit must not fire while it waits.
  process.env.AITEAM_ASK_WAIT_SEC = '0.4';
  try {
    const s = new FakeSession();
    const { params } = stageParams({ timeoutMs: 150 });
    const running = runClaudeStage(params, s.deps);
    await s.waitReceived(1);
    const outcome = s.askSession!.ask({ question: '어느 쪽?', options: ['A', 'B'], defaultAnswer: 'A' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(s.interrupts, 0, '기다리는 동안에는 시간 제한이 흐르지 않는다');
    const o = await outcome;
    assert.equal(o.kind, 'assumed');
    // Answering ended the hold: the rest of the 150ms runs out after it.
    const r = await running;
    assert.equal(s.interrupts, 1);
    assert.equal(r.timedOut, true);
  } finally {
    delete process.env.AITEAM_ASK_WAIT_SEC;
  }
});

test('크레딧으로 넘어가려 하면 바로 멈추고 한도 걸림으로 보고한다 — 대기 중인 메모로 새 턴을 열지 않는다', async () => {
  const s = new FakeSession();
  s.onInterrupt = () => {}; // the CLI answers later, below
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  s.emit({
    type: 'rate_limit_event',
    rate_limit_info: { status: 'allowed_warning', resetsAt: 1_900_000_000, isUsingOverage: true },
  } as unknown as SDKMessage);
  // The input closes before the interrupted turn even reports back.
  await Promise.race([
    s.waitInputEnd(),
    // unref: once the input closes, this timer must not hold the file open for its full 2s.
    new Promise((_, reject) => setTimeout(() => reject(new Error('입력이 닫히지 않았어요')), 2000).unref()),
  ]);
  assert.equal(s.interrupts, 1);
  const note = insertSteerNote(params.runId, '크레딧으로 넘어간 뒤의 메모');
  assert.equal(deliverSteerNow(params.runId), 0, '멈추는 중에는 메모를 넣지 않는다');
  s.emit(result({ subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], queued_turn_count: 1 }));
  s.end();
  const r = await running;
  assert.deepEqual(r.rateLimit, { status: 'rejected', resetsAt: 1_900_000_000 });
  assert.equal(listSteerNotes(params.runId).find((x) => x.id === note.id)?.consumedAt, null, '다음 단계가 받는다');
});

// --- a limit warning is not a limit ------------------------------------------------

const limitEvent = (status: string, over: Record<string, unknown> = {}): SDKMessage =>
  ({
    type: 'rate_limit_event',
    rate_limit_info: { status, resetsAt: 1_900_000_000, ...over },
  }) as unknown as SDKMessage;

const limitMessage = (): SDKMessage =>
  ({ ...(assistant("You've hit your session limit") as object), error: 'rate_limit' }) as unknown as SDKMessage;

/** Plays one stage: the given messages in order, then the end of the stream. */
async function play(...messages: Array<SDKMessage | Error>) {
  const s = new FakeSession();
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  for (const m of messages) s.emit(m);
  s.end();
  return running;
}

test('거절 뒤에 경고가 와도 거절은 남는다', async () => {
  const r = await play(limitEvent('rejected'), limitEvent('allowed_warning', { resetsAt: 1_900_500_000 }), result());
  assert.deepEqual(r.rateLimit, { status: 'rejected', resetsAt: 1_900_000_000 });
});

test('거절 뒤에 다시 allowed가 오면 걸린 것이 아니다', async () => {
  const r = await play(limitEvent('rejected'), limitEvent('allowed'), result());
  assert.equal(r.rateLimit?.status, 'allowed');
});

test('경고만 받고 성공하면 경고 그대로 — 걸림이 아니다', async () => {
  const r = await play(limitEvent('allowed_warning'), result());
  assert.equal(r.isError, false);
  assert.equal(r.rateLimit?.status, 'allowed_warning');
});

test('경고 뒤에 한도 에러로 끝나면 거절이다 — api_error_status 429, rate_limit 오류, 오류 문구', async () => {
  const endings: SDKMessage[][] = [
    [result({ is_error: true, api_error_status: 429 })],
    [limitMessage(), result({ is_error: true })],
    [result({ subtype: 'error_during_execution', is_error: true, errors: ['API Error: 429 rate_limit_error'] })],
  ];
  for (const ending of endings) {
    const r = await play(limitEvent('allowed_warning'), ...ending);
    assert.deepEqual(r.rateLimit, { status: 'rejected', resetsAt: null });
  }
});

test('한도 에러를 던지며 끝나도 거절이다 — 마지막 이벤트가 경고였거나 allowed였어도', async () => {
  const warned = await play(limitEvent('allowed_warning'), new Error('API Error: 429 rate limit'));
  assert.deepEqual(warned.rateLimit, { status: 'rejected', resetsAt: null });
  const silent = await play(limitEvent('allowed_warning'), limitMessage(), new Error('Claude Code process exited with code 1'));
  assert.deepEqual(silent.rateLimit, { status: 'rejected', resetsAt: null });
  // 거절 이벤트가 아닌 것의 리셋 시각은 쓰지 않는다 — 시각 없이 backoff로 다시 본다.
  const allowed = await play(limitEvent('allowed'), new Error('API Error: 429 rate limit'));
  assert.deepEqual(allowed.rateLimit, { status: 'rejected', resetsAt: null });
});

test('경고가 있었어도 한도와 상관없는 에러는 거절로 바꾸지 않는다', async () => {
  const r = await play(
    limitEvent('allowed_warning'),
    result({ subtype: 'error_during_execution', is_error: true, errors: ['tool crashed'] }),
  );
  assert.equal(r.isError, true);
  assert.equal(r.rateLimit?.status, 'allowed_warning');
});

test('크레딧 차단 뒤에 온 이벤트는 거절을 풀지 못한다', async () => {
  const s = new FakeSession();
  s.onInterrupt = () => {};
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  s.emit(limitEvent('allowed', { isUsingOverage: true }));
  s.emit(limitEvent('allowed', { resetsAt: 1_900_500_000 }));
  s.emit(result({ subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] }));
  s.end();
  const r = await running;
  assert.deepEqual(r.rateLimit, { status: 'rejected', resetsAt: 1_900_000_000 });
});

test('SDK가 401을 던지면 로그인 문제로 분류하고, 그 전에 끝난 턴의 사용량은 남긴다', async () => {
  const s = new FakeSession();
  const { params } = stageParams();
  const running = runClaudeStage(params, s.deps);
  await s.waitReceived(1);
  s.emit(result({ queued_turn_count: 1 }));
  s.emit(new Error('API Error: 401 OAuth access token is invalid'));
  const r = await running;
  assert.equal(r.authError, true);
  assert.equal(r.isError, true);
  assert.equal(r.usage.inputTokens, 10);
  await s.waitInputEnd(); // throwing still closes the input (the stage would hang otherwise)
});

test('Fable 모델 id는 세션을 열기 전에 거부한다', async () => {
  const s = new FakeSession();
  const { params } = stageParams({ modelId: 'claude-fable-5' });
  await assert.rejects(runClaudeStage(params, s.deps), /model policy violation/);
  assert.equal(s.options, undefined);
});

// --- M60: an interrupted stage continues its own conversation ---------------------------

const ZERO = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const RESUME = { sessionId: 'sess-old', promptText: '이어서 해 주세요' };

/** Deps that hand out one scripted session per query() call, in order. */
function sequence(sessions: FakeSession[], sessionCwd: (id: string, cwd: string) => Promise<string | null>) {
  let next = 0;
  return {
    ...sessions[0].deps,
    query: (args: Parameters<FakeSession['deps']['query']>[0]) => sessions[next++].deps.query(args),
    sessionCwd,
  };
}

test('멈췄던 대화가 같은 폴더에 남아 있으면 이어 열고, 짧은 이어 하기 말만 보낸다 (M60)', async () => {
  const s = new FakeSession();
  const { params } = stageParams({ resume: RESUME });
  const running = runClaudeStage(params, sequence([s], async () => dir));
  await s.waitReceived(1);
  assert.equal(s.options?.resume, 'sess-old');
  assert.equal(textOf(s.received[0]), '이어서 해 주세요', '원래 지시는 대화에 이미 있다');
  s.emit(assistant('## 보고\n남은 일을 끝냈어요'));
  s.emit(result({ result: '## 보고\n남은 일을 끝냈어요', session_id: 'sess-old' }));
  await s.waitInputEnd();
  s.end();
  const r = await running;
  assert.equal(r.isError, false);
  assert.equal(r.resumed, true);
  assert.equal(r.sessionId, 'sess-old');
});

for (const [why, where] of [
  ['저장된 대화가 없으면', async () => null],
  ['다른 폴더(따로 작업 공간으로 옮긴 뒤)의 대화면', async () => join(dir, 'elsewhere')],
  ['찾다가 오류가 나면', async () => Promise.reject(new Error('EACCES'))],
] as const) {
  test(`${why} 새 대화로 처음부터 — 전체 지시를 보낸다 (M60)`, async () => {
    const s = new FakeSession();
    const { params } = stageParams({ resume: RESUME });
    const running = runClaudeStage(params, sequence([s], where));
    await s.waitReceived(1);
    assert.equal(s.options?.resume, undefined);
    assert.equal(textOf(s.received[0]), '할 일: 버튼 만들기');
    s.emit(result({ session_id: 'sess-new' }));
    await s.waitInputEnd();
    s.end();
    const r = await running;
    assert.equal(r.resumed, false);
    assert.equal(r.sessionId, 'sess-new', '새 대화의 id를 알려 준다');
  });
}

test('CLI가 이어 열기를 거절하면(아무것도 못 하고 오류) 같은 호출에서 새 대화로 다시 (M60)', async () => {
  const refused = new FakeSession();
  const fresh = new FakeSession();
  const { params } = stageParams({ resume: RESUME });
  const running = runClaudeStage(params, sequence([refused, fresh], async () => dir));
  await refused.waitReceived(1);
  refused.emit(result({ subtype: 'error_during_execution', is_error: true, errors: ['No conversation found'], usage: ZERO }));
  refused.end();

  await fresh.waitReceived(1);
  assert.equal(fresh.options?.resume, undefined);
  assert.equal(textOf(fresh.received[0]), '할 일: 버튼 만들기');
  fresh.emit(result({ result: '처음부터 했어요', session_id: 'sess-new' }));
  await fresh.waitInputEnd();
  fresh.end();
  const r = await running;
  assert.equal(r.isError, false);
  assert.equal(r.resumed, false);
  assert.equal(r.sessionId, 'sess-new');
});

test('이어 연 대화가 또 한도에 걸리면 새로 시작하지 않고 그대로 멈춤으로 보고한다 (M60)', async () => {
  const s = new FakeSession();
  const { params } = stageParams({ resume: RESUME });
  const running = runClaudeStage(params, sequence([s], async () => dir));
  await s.waitReceived(1);
  s.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000 } } as unknown as SDKMessage);
  s.emit(result({ subtype: 'error_during_execution', is_error: true, errors: ['rate limited'], usage: ZERO, session_id: 'sess-old' }));
  s.end();
  const r = await running;
  assert.deepEqual(r.rateLimit, { status: 'rejected', resetsAt: 1_900_000_000 });
  assert.equal(r.resumed, true);
  assert.equal(r.sessionId, 'sess-old', 'SDK가 알려 준 대화 — 다음 시도가 이것을 이어 연다');
});
