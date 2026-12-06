import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * M59 사진 첨부, at the engine edge — no CLI, no tokens: a Claude stage puts
 * the pictures as base64 image blocks ahead of the prompt in its FIRST
 * message (later notes stay text), and a Codex stage hands them over as
 * local_image paths.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-attach-engine-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.AITEAM_PHONE_NOTIFY = '0';
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
process.env.AITEAM_ASK_OWNER = '0';
delete process.env.AITEAM_TEST_FAKE_ENGINE;
const codexHome = join(dir, 'codex-home');
mkdirSync(codexHome, { recursive: true });
process.env.CODEX_HOME = codexHome;

const { runClaudeStage } = await import('../src/engine/claude-agent.js');
const { StageInput, stageImageBlocks } = await import('../src/engine/stage-input.js');
const codex = await import('../src/engine/codex-agent.js');
const loginStatus = await import('../src/engine/login-status.js');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 7)]);
const pngPath = join(dir, '0.png');
const jpgPath = join(dir, '1.jpg');
writeFileSync(pngPath, PNG);
writeFileSync(jpgPath, JPEG);
const images = [
  { path: pngPath, mediaType: 'image/png' as const, name: '버그.png', inherited: false },
  { path: jpgPath, mediaType: 'image/jpeg' as const, name: null, inherited: true },
];

const result = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '봤어요',
  num_turns: 1,
  duration_ms: 1,
  duration_api_ms: 1,
  stop_reason: null,
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  modelUsage: {},
  permission_denials: [],
  queued_turn_count: 0,
  uuid: 'u',
  session_id: 's',
} as unknown as SDKMessage;

/** A one-turn stand-in for query(): records what came in, answers once the first message is there. */
function oneTurn(received: SDKUserMessage[]) {
  return {
    query: ({ prompt }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
      const it = prompt[Symbol.asyncIterator]();
      return {
        async interrupt() {
          return undefined;
        },
        async *[Symbol.asyncIterator]() {
          const first = await it.next();
          if (!first.done) received.push(first.value);
          yield result;
          // Drain until runClaudeStage closes the input, like the CLI would.
          for (let next = await it.next(); !next.done; next = await it.next()) received.push(next.value);
        },
      };
    },
    loginStatus: async () => ({ ready: true, reason: null }),
  };
}

const baseParams = {
  stage: 'backend',
  systemPrompt: 'SYSTEM',
  promptText: '## 첨부 사진\n사진 2장\n\n할 일: 버튼 고치기',
  modelId: 'claude-sonnet-test',
  cwd: dir,
  maxTurns: 3,
  engine: 'claude' as const,
};

test('Claude: 첫 메시지에 사진이 base64 이미지 블록으로 글보다 앞에 들어간다', async () => {
  const received: SDKUserMessage[] = [];
  const r = await runClaudeStage({ ...baseParams, runId: 'img-run-1', images }, oneTurn(received));
  assert.equal(r.isError, false);
  const content = received[0].message.content as Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }>;
  assert.deepEqual(
    content.map((b) => b.type),
    ['image', 'image', 'text'],
  );
  assert.equal(content[0].source?.type, 'base64');
  assert.equal(content[0].source?.media_type, 'image/png');
  assert.deepEqual(Buffer.from(content[0].source!.data, 'base64'), PNG);
  assert.equal(content[1].source?.media_type, 'image/jpeg');
  assert.equal(content[2].text, baseParams.promptText);
});

test('Claude: 사진이 없으면 첫 메시지는 예전처럼 글 하나', async () => {
  const received: SDKUserMessage[] = [];
  await runClaudeStage({ ...baseParams, runId: 'img-run-2' }, oneTurn(received));
  assert.deepEqual(received[0].message.content, [{ type: 'text', text: baseParams.promptText }]);
});

test('사라진 사진 파일은 빼고 보내고 단계는 그대로 돈다', () => {
  const { blocks, missing } = stageImageBlocks([...images, { ...images[0], path: join(dir, 'gone.png') }]);
  assert.equal(blocks.length, 2);
  assert.equal(missing, 1);

  // A note sent later stays words only — the pictures go in once.
  const input = new StageInput();
  input.push('첫 메시지', { images: blocks });
  input.push('나중 메모', { live: true });
  input.close();
  return (async () => {
    const seen: SDKUserMessage[] = [];
    for await (const m of input) seen.push(m);
    assert.equal((seen[0].message.content as unknown[]).length, 3);
    assert.deepEqual(seen[1].message.content, [{ type: 'text', text: '나중 메모' }]);
  })();
});

test('Codex: 사진은 local_image 경로로, 글은 text로 넘긴다 — 사진이 없으면 예전처럼 글 한 덩어리', async () => {
  loginStatus.setLoginStatusRunnerForTests((_command, args) =>
    args.includes('--json')
      ? { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }), stderr: '' }
      : { status: 0, stdout: '', stderr: 'Logged in using ChatGPT' },
  );
  const inputs: unknown[] = [];
  codex.setCodexThreadFactoryForTests(async () => ({
    async runStreamed(input) {
      inputs.push(input);
      return {
        events: (async function* () {
          yield { type: 'item.completed', item: { type: 'agent_message', text: '봤어요' } };
          yield { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } };
        })(),
      };
    },
  }));
  try {
    const withImages = await codex.runCodexStage({ ...baseParams, engine: 'codex', runId: 'codex-img', permissionMode: 'acceptEdits', images });
    assert.equal(withImages.isError, false);
    const turn = inputs[0] as Array<{ type: string; text?: string; path?: string }>;
    assert.ok(Array.isArray(turn));
    assert.equal(turn[0].type, 'text');
    assert.match(turn[0].text ?? '', /할 일: 버튼 고치기/);
    assert.deepEqual(turn.slice(1), [
      { type: 'local_image', path: pngPath },
      { type: 'local_image', path: jpgPath },
    ]);

    await codex.runCodexStage({ ...baseParams, engine: 'codex', runId: 'codex-plain', permissionMode: 'acceptEdits' });
    assert.equal(typeof inputs[1], 'string');
  } finally {
    codex.setCodexThreadFactoryForTests(null);
    loginStatus.setLoginStatusRunnerForTests(null);
  }
});
