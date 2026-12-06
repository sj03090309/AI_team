import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';

/**
 * M55 ③: the live activity log — tool calls become short, scrubbed entries that
 * are stored (capped per run), broadcast, and listed. Nothing here starts a real
 * agent: Claude's mapping is tested on the tool_use shape directly, Codex through
 * a scripted thread, and the fake engine through its own switch.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-activity-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
const codexHome = join(dir, 'codex-home');
mkdirSync(codexHome, { recursive: true });
process.env.CODEX_HOME = codexHome;

const act = await import('../src/engine/activity.js');
const { insertActivity, listActivityByRun, ACTIVITY_MAX_PER_RUN } = await import('../src/db/activity.js');
const { getDb } = await import('../src/db/index.js');
const { registerClient } = await import('../src/ws/hub.js');
const { runAgentStage } = await import('../src/engine/claude-agent.js');
const codex = await import('../src/engine/codex-agent.js');
const loginStatus = await import('../src/engine/login-status.js');

const CWD = '/work/shop';

// --- tool_use → entry ------------------------------------------------------

test('도구 호출을 종류별로 나눈다 (읽기·고치기·쓰기·실행·찾기·기타)', () => {
  const table: Array<[string, unknown, string, string]> = [
    ['Read', { file_path: '/work/shop/src/a.ts' }, 'read', 'src/a.ts'],
    ['NotebookRead', { notebook_path: '/work/shop/n.ipynb' }, 'read', 'n.ipynb'],
    ['Edit', { file_path: '/work/shop/src/a.ts', old_string: 'x', new_string: 'y' }, 'edit', 'src/a.ts'],
    ['MultiEdit', { file_path: '/work/shop/src/b.ts', edits: [] }, 'edit', 'src/b.ts'],
    ['NotebookEdit', { notebook_path: '/work/shop/n.ipynb' }, 'edit', 'n.ipynb'],
    ['Write', { file_path: '/work/shop/NEW.md', content: '...' }, 'write', 'NEW.md'],
    ['Bash', { command: 'pnpm test --filter server' }, 'run', 'pnpm test --filter server'],
    ['Grep', { pattern: 'registerRoutes', path: '/work/shop' }, 'search', 'registerRoutes'],
    ['Glob', { pattern: '**/*.test.ts' }, 'search', '**/*.test.ts'],
    ['WebSearch', { query: 'fastify hooks' }, 'search', 'fastify hooks'],
    ['WebFetch', { url: 'https://example.com/docs' }, 'search', 'https://example.com/docs'],
    ['TodoWrite', { todos: [] }, 'other', 'TodoWrite'],
  ];
  for (const [name, input, kind, target] of table) {
    assert.deepEqual(act.describeToolUse(name, input, CWD), { kind, target }, name);
  }
});

test('경로는 단계의 작업 폴더 기준 상대경로로, 폴더 밖이면 ~ 또는 절대경로로 보여준다', () => {
  assert.equal(act.displayPath('/work/shop/src/x.ts', CWD), 'src/x.ts');
  assert.equal(act.displayPath('src/x.ts', CWD), 'src/x.ts', '상대경로는 그대로');
  assert.equal(act.displayPath('/work/shop', CWD), '.');
  assert.equal(act.displayPath(`${homedir()}/notes/a.md`, CWD), '~/notes/a.md');
  assert.equal(act.displayPath('/etc/hosts', CWD), '/etc/hosts');
  // 이름만 닮은 형제 폴더는 안쪽으로 착각하지 않는다.
  assert.equal(act.displayPath('/work/shop-old/a.ts', CWD), '/work/shop-old/a.ts');
});

test('입력이 비었거나 모양이 달라도 던지지 않고 도구 이름으로 보여준다', () => {
  assert.deepEqual(act.describeToolUse('Read', {}, CWD), { kind: 'read', target: 'Read' });
  assert.deepEqual(act.describeToolUse('Bash', null, CWD), { kind: 'run', target: 'Bash' });
  assert.deepEqual(act.describeToolUse('Edit', { file_path: 42 }, CWD), { kind: 'edit', target: 'Edit' });
  assert.deepEqual(act.describeToolUse('mcp__x__y', 'text', CWD), { kind: 'other', target: 'mcp__x__y' });
});

// --- scrubbing -------------------------------------------------------------

test('비밀처럼 보이는 값은 가린다', () => {
  const cases: Array<[string, RegExp[]]> = [
    ['curl -H "x-api-key: sk-ant-api03-AbCdEf123456789xyz" https://a.b', [/sk-ant/, /AbCdEf/]],
    ['git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/a/b', [/ghp_abc/]],
    ['echo gho_abcdefghijklmnopqrstuvwxyz0123456789', [/gho_abc/]],
    ['export T=github_pat_11ABCDEFG0abcdefghijklmnop_qrstuvwxyz', [/github_pat_11/]],
    ['curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" x', [/eyJhbGci/]],
    ['echo 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', [/9f86d081/]],
    ['echo dGhpcy1pcy1hLXZlcnktbG9uZy1iYXNlNjQtc2VjcmV0LXZhbHVlMTIz', [/dGhpcy1/]],
    ['DATABASE_URL=postgres://u:pw@h/db API_KEY="a b c" npm start', [/postgres/, /pw@/, /a b c/]],
    ['node x.js --api-key=hunter2hunter2 --token=zzz', [/hunter2/, /zzz/]],
    ['curl "https://a.b/c?password=hunter2&page=2"', [/hunter2/]],
  ];
  for (const [raw, forbidden] of cases) {
    const out = act.scrubTarget(raw);
    for (const re of forbidden) assert.doesNotMatch(out, re, `${raw}  →  ${out}`);
    assert.match(out, /\*\*\*/, `가린 자리가 보여야 한다: ${out}`);
  }
  assert.equal(act.scrubTarget('NODE_ENV=production npm test'), 'NODE_ENV=*** npm test');
});

test('평범한 명령과 깊은 경로는 건드리지 않는다', () => {
  for (const ok of [
    'pnpm --filter @aiteam/server test',
    'git status --short',
    'ls packages/server/src/orchestrator/pipeline.ts',
    'cat packages/server/src/some/really/deep/folder/structure/that/goes/on/file.ts',
    'registerHttpRoutesForEverythingInTheWholeApplication',
    'grep -rn "token" src',
  ]) {
    assert.equal(act.scrubTarget(ok), ok);
  }
});

test('160자로 줄이되, 비밀은 자르기 전에 가려서 앞부분이 새지 않는다', () => {
  const long = `echo ${'a '.repeat(200)}`;
  const out = act.scrubTarget(long);
  assert.equal(out.length, act.TARGET_MAX_CHARS);
  assert.ok(out.endsWith('…'));

  // 비밀이 잘리는 지점(160자 근처)에 걸쳐 있어도 앞부분이 남지 않는다.
  const straddle = `${'x '.repeat(76)}sk-live-ABCDEFGHIJKLMNOPQRSTUV tail`;
  const cut = act.scrubTarget(straddle);
  assert.doesNotMatch(cut, /sk-live/);
  assert.ok(cut.length <= act.TARGET_MAX_CHARS);

  // 아주 큰 입력도 한 줄로 짧게 끝난다.
  const huge = act.scrubTarget(`cat <<EOF\n${'line\n'.repeat(500_000)}EOF`);
  assert.ok(huge.length <= act.TARGET_MAX_CHARS);
  assert.doesNotMatch(huge, /\n/);
  assert.equal(act.scrubTarget(''), '');
});

// --- store, cap, broadcast --------------------------------------------------

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
}

test('기록하면 저장되고, 접속한 화면에 activity 이벤트로 퍼진다', () => {
  const socket = new FakeSocket();
  registerClient(socket as unknown as WebSocket);
  const ctx = { runId: 'run-a', stage: 'backend', role: 'backend', cwd: CWD };

  act.recordToolUse(ctx, 'Edit', { file_path: '/work/shop/src/a.ts' });
  act.recordToolUse(ctx, 'Bash', { command: 'API_KEY=abc123 pnpm test' });

  const stored = listActivityByRun('run-a', 200);
  assert.deepEqual(stored.map((e) => [e.kind, e.target]), [['edit', 'src/a.ts'], ['run', 'API_KEY=*** pnpm test']]);
  assert.ok(stored[0].id < stored[1].id, '오래된 것이 먼저');
  assert.equal(stored[0].role, 'backend');
  assert.equal(stored[0].stage, 'backend');
  assert.ok(!Number.isNaN(Date.parse(stored[0].at)));

  const events = socket.sent.map((s) => JSON.parse(s) as { type: string; entry: typeof stored[number] });
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'activity');
  assert.deepEqual(events[0].entry, stored[0]);
  socket.emit('close');
});

test('role이 없는 호출(비서·정찰 같은 곁가지)은 기록하지 않는다', () => {
  act.recordToolUse({ runId: 'side-run', stage: 'assistant', cwd: CWD }, 'Read', { file_path: '/work/shop/a' });
  assert.equal(listActivityByRun('side-run', 10).length, 0);
});

test('한 run은 500줄까지만 남기고 가장 오래된 것부터 지운다 — 다른 run은 그대로', () => {
  for (let i = 0; i < 3; i++) insertActivity({ runId: 'other', stage: 's', role: 'pm', kind: 'read', target: `o${i}` });
  for (let i = 0; i < ACTIVITY_MAX_PER_RUN + 25; i++) {
    insertActivity({ runId: 'busy', stage: 's', role: 'backend', kind: 'run', target: `cmd ${i}` });
  }
  const all = listActivityByRun('busy', 10_000);
  assert.equal(all.length, ACTIVITY_MAX_PER_RUN);
  assert.equal(all[0].target, 'cmd 25', '앞의 25줄이 지워졌다');
  assert.equal(all.at(-1)?.target, `cmd ${ACTIVITY_MAX_PER_RUN + 24}`);
  assert.equal(listActivityByRun('other', 10).length, 3);
});

test('limit은 가장 최근 몇 줄만 오래된 순서로 돌려준다', () => {
  const last = listActivityByRun('busy', 3);
  assert.deepEqual(last.map((e) => e.target), ['cmd 522', 'cmd 523', 'cmd 524']);
  assert.deepEqual(listActivityByRun('nobody', 5), []);
});

test('기록이 실패해도 엔진 쪽으로 던지지 않는다', () => {
  const db = getDb();
  db.exec('DROP TABLE activity');
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...a: unknown[]) => void warned.push(a.join(' '));
  try {
    assert.doesNotThrow(() =>
      act.recordToolUse({ runId: 'x', stage: 's', role: 'pm', cwd: CWD }, 'Read', { file_path: '/work/shop/a' }),
    );
  } finally {
    console.warn = warn;
    db.exec(`CREATE TABLE activity (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, stage TEXT NOT NULL, role TEXT NOT NULL,
      kind TEXT NOT NULL, target TEXT NOT NULL, at TEXT NOT NULL); CREATE INDEX idx_activity_run ON activity(run_id);`);
  }
  assert.ok(warned.some((w) => /\[activity\]/.test(w)), '조용히 삼키지 않고 로그에 남긴다');
});

// --- fake engine -------------------------------------------------------------

test('가짜 엔진은 단계마다 2~3줄을 남기고, role이 없으면 남기지 않는다', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-activity-fake-'));
  const base = { systemPrompt: 's', promptText: 'p', modelId: 'm', cwd, maxTurns: 3 };
  for (const stage of ['pm', 'backend', 'qa']) {
    await runAgentStage({ ...base, stage, role: stage, runId: `fake-${stage}` });
    const n = listActivityByRun(`fake-${stage}`, 50).length;
    assert.ok(n >= 2 && n <= 3, `${stage}: ${n}줄`);
  }
  const qa = listActivityByRun('fake-qa', 50);
  assert.ok(qa.some((e) => e.kind === 'run'));
  await runAgentStage({ ...base, stage: 'pm', runId: 'fake-norole' });
  assert.equal(listActivityByRun('fake-norole', 50).length, 0);
});

// --- Codex -------------------------------------------------------------------

function setChatgptLogin(): void {
  loginStatus.setLoginStatusRunnerForTests((_command, args) =>
    args.includes('--json')
      ? { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }), stderr: '' }
      : { status: 0, stdout: '', stderr: 'Logged in using ChatGPT' },
  );
}

function scripted(events: object[]): void {
  codex.setCodexThreadFactoryForTests(async () => ({
    async runStreamed() {
      return {
        events: (async function* () {
          for (const e of events) yield e as never;
        })(),
      };
    },
  }));
}

test('Codex의 명령·파일 변경·검색도 같은 모양으로 남긴다 (시작·끝 두 번 알려도 한 줄)', async () => {
  setChatgptLogin();
  scripted([
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'pnpm test', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'pnpm test', status: 'completed' } },
    { type: 'item.completed', item: { id: 'f1', type: 'file_change', status: 'completed', changes: [
      { path: `${dir}/src/new.ts`, kind: 'add' },
      { path: `${dir}/src/old.ts`, kind: 'update' },
      { path: `${dir}/src/gone.ts`, kind: 'delete' },
    ] } },
    { type: 'item.started', item: { id: 'w1', type: 'web_search', query: '' } },
    { type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'sqlite wal checkpoint' } },
    { type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'TOKEN=abc123 ./deploy.sh' } },
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '끝' } },
    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
  ]);
  const r = await codex.runCodexStage({
    stage: 'backend', role: 'backend', systemPrompt: 's', promptText: 'p', modelId: 'x', cwd: dir, maxTurns: 5,
    runId: 'codex-activity', permissionMode: 'acceptEdits',
  });
  assert.equal(r.isError, false);
  assert.deepEqual(
    listActivityByRun('codex-activity', 50).map((e) => [e.kind, e.target]),
    [
      ['run', 'pnpm test'],
      ['write', 'src/new.ts'],
      ['edit', 'src/old.ts'],
      ['other', '삭제: src/gone.ts'],
      ['search', 'sqlite wal checkpoint'],
      ['run', 'TOKEN=*** ./deploy.sh'],
    ],
  );
});
