import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { WorkspaceSettingsView } from '@aiteam/shared';
import { git } from './helpers.js';

/**
 * M59 놀 때 폴더 건강검진: with the queue empty the server runs a folder's tests
 * (and its typecheck script) itself — no model call — and only files what is
 * broken as a suggestion, once, closing it again when a later check passes.
 * Every folder here is a real git repository and every "test suite" a real
 * shell command that passes or fails.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-health-'));
const dbPath = join(dir, 'db.sqlite');
process.env.DB_PATH = dbPath;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
delete process.env.AITEAM_HEALTH_CHECK;
// As if unset — and a developer's own .env can't switch it back on (dotenv never overrides).
process.env.AITEAM_STUDY = '';

// A database from before this feature: the backlog with one of the scout's old ideas in it.
const old = new Database(dbPath);
old.exec(`
  CREATE TABLE backlog (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, detail TEXT NOT NULL, source TEXT NOT NULL,
    run_id TEXT, workspace_path TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'queued', 'dismissed')),
    task_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO backlog VALUES ('old-idea', '링크 하나로 큰 파일 주고받기', '내용', 'scout', NULL, '', 'open', NULL,
    '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z');
`);
old.close();

const { config } = await import('../src/config.js');
const { getDb } = await import('../src/db/index.js');
const health = await import('../src/health/index.js');
const { getFolderHealth, saveFolderHealth } = await import('../src/db/folder-health.js');
const { getBacklogItem, listBacklog, updateBacklogStatus } = await import('../src/db/backlog.js');
const { getTask, insertTask, updateTask } = await import('../src/db/tasks.js');
const { saveWorkspaceSettings } = await import('../src/db/workspace-settings.js');
const { getQuotaState } = await import('../src/db/quota.js');
const { EMPTY_WORKSPACE_SETTINGS, FOLDER_HEALTH_SOURCE } = await import('@aiteam/shared');
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

/** This checkout — the runner never checks itself. */
const SELF_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));

const commitAll = (cwd: string, message: string) => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', message);
};

/** A git repository with these files committed. */
function project(files: Record<string, string>, name = 'proj'): string {
  const ws = join(mkdtempSync(join(tmpdir(), 'aiteam-health-ws-')), name);
  mkdirSync(ws);
  for (const [file, body] of Object.entries(files)) writeFileSync(join(ws, file), body);
  git(ws, 'init', '-q', '.');
  commitAll(ws, 'init');
  return ws;
}

/** The team has worked in this folder before (the only folders ever checked). */
function workedIn(ws: string, status: 'completed' | 'pending' | 'running' | 'paused' = 'completed'): string {
  const t = insertTask({ id: randomUUID(), prompt: '예전 작업', preset: 'build-fix', workspacePath: ws });
  if (status !== 'pending') updateTask(t.id, { status });
  return t.id;
}

/** A folder whose "test suite" is `sh test.sh`. */
function shellProject(script: string, name?: string): string {
  const ws = project({ 'test.sh': script, 'README.md': '# 연습\n' }, name);
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'sh test.sh' });
  workedIn(ws);
  return ws;
}

const healthItems = (ws: string) =>
  listBacklog(true).filter((b) => b.source === FOLDER_HEALTH_SOURCE && resolve(b.workspacePath) === resolve(ws));

async function check(ws: string, opts: Parameters<typeof health.checkFolderHealth>[1] = {}) {
  const outcome = await health.checkFolderHealth(ws, opts);
  assert.equal(outcome.kind, 'checked', JSON.stringify(outcome));
  if (outcome.kind !== 'checked') throw new Error('unreachable');
  return outcome;
}

// --- settings --------------------------------------------------------------------------------

test('건강검진은 기본으로 켜져 있고, 공부는 기본으로 꺼져 있다 (M60)', () => {
  assert.equal(config.studyEnabled, false);
  assert.equal(config.healthCheckEnabled, true);
  assert.equal(config.healthCheckIntervalMs, 12 * 60 * 60_000, '같은 폴더는 기본 12시간에 한 번');
});

test('기존 DB에 검진 기록 표가 생기고, 정찰(M60에 없앰)이 남긴 열린 아이디어는 지우지 않고 "안 할래요"로 넘긴다', () => {
  const tables = (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
    (r) => r.name,
  );
  assert.ok(tables.includes('folder_health'));
  assert.equal(getBacklogItem('old-idea')?.status, 'dismissed');
  assert.equal(getBacklogItem('old-idea')?.source, 'scout');
});

// --- which folder, and when (first, while these are the only folders) -------------------------

test('어느 폴더를: 작업한 적 있는 git 폴더만, 한 번도 안 본 것 → 오래된 것 순, 12시간 안에 본 건 빼고, 이 프로그램 자신도 빼고', () => {
  const never = shellProject('exit 0\n', 'never');
  const stale = shellProject('exit 0\n', 'stale');
  const fresh = shellProject('exit 0\n', 'fresh');
  const notGit = mkdtempSync(join(tmpdir(), 'aiteam-health-plain-'));
  workedIn(notGit);
  workedIn(SELF_ROOT);
  const now = Date.now();
  const summary = (hoursAgo: number) => ({
    status: 'passed' as const,
    checkedAt: new Date(now - hoursAgo * 60 * 60_000).toISOString(),
    headSha: 'abc',
    note: '',
    checks: [],
  });
  saveFolderHealth(stale, summary(13), {});
  saveFolderHealth(fresh, summary(1), {});

  assert.deepEqual(health.dueFolders({ now }), [never, stale]);
  assert.deepEqual(health.dueFolders({ now, busy: new Set([never]) }), [stale], '작업이 잡고 있는 폴더는 빼요');

  // The first one isn't ready (the owner left an edit) — skip it, take the next.
  writeFileSync(join(never, 'README.md'), '# 고치는 중\n');
  assert.equal(health.nextHealthTarget({ now }), stale);
  // Both were just tried: not again on the next tick, but an hour later.
  assert.equal(health.nextHealthTarget({ now: now + 5_000 }), null);
  assert.equal(health.nextHealthTarget({ now: now + health.HEALTH_RETRY_MS + 1 }), stale);
  git(never, 'checkout', '--', 'README.md');
  health.resetHealthMemoryForTests();
});

// --- safety: when not to check ---------------------------------------------------------------

test('건너뛰기: 기다리거나 진행 중인 작업이 있으면, git 폴더가 아니면, 커밋 안 된 변경(추적·새 파일)이 있으면 — 기록도 안 남긴다', async () => {
  for (const status of ['pending', 'running', 'paused'] as const) {
    const ws = shellProject('exit 0\n');
    workedIn(ws, status);
    const outcome = await health.checkFolderHealth(ws);
    assert.deepEqual(outcome, { kind: 'skipped', reason: '이 폴더에 기다리거나 진행 중인 작업이 있어요' }, status);
    assert.equal(getFolderHealth(ws), null);
  }

  const plain = mkdtempSync(join(tmpdir(), 'aiteam-health-plain-'));
  assert.equal((await health.checkFolderHealth(plain)).kind, 'skipped');

  const edited = shellProject('exit 0\n');
  writeFileSync(join(edited, 'README.md'), '# 주인이 고치는 중\n');
  assert.deepEqual(await health.checkFolderHealth(edited), {
    kind: 'skipped',
    reason: '커밋 안 된 변경이 있어요 (주인이 작업 중일 수 있어요)',
  });
  const added = shellProject('exit 0\n');
  writeFileSync(join(added, 'new-file.ts'), 'export {};\n');
  assert.equal((await health.checkFolderHealth(added)).kind, 'skipped');
  assert.equal(getFolderHealth(edited), null);
  assert.equal(readFileSync(join(edited, 'README.md'), 'utf8'), '# 주인이 고치는 중\n', '주인 변경은 그대로');
});

// --- results -------------------------------------------------------------------------------------

test('통과하는 폴더: 통과로 적고 제안은 안 올린다 — 모델은 부르지 않는다(토큰 0)', async () => {
  const tokensBefore = getQuotaState('claude').windowTokensUsed + getQuotaState('codex').windowTokensUsed;
  const ws = shellProject('echo "3 passed"\nexit 0\n');
  const { record, added, closed } = await check(ws);
  assert.equal(record.status, 'passed');
  assert.deepEqual(
    record.checks.map((c) => [c.kind, c.command, c.status, c.exitCode]),
    [['test', 'sh test.sh', 'passed', 0]],
  );
  assert.equal(record.headSha, git(ws, 'rev-parse', 'HEAD'));
  assert.equal(record.note, '');
  assert.deepEqual([added, closed], [0, 0]);
  assert.equal(healthItems(ws).length, 0);
  assert.equal(getQuotaState('claude').windowTokensUsed + getQuotaState('codex').windowTokensUsed, tokensBefore);

  // The folder settings screen shows it.
  const res = await app.inject({ method: 'GET', url: `/api/workspace-settings?path=${encodeURIComponent(ws)}` });
  const view = res.json() as WorkspaceSettingsView;
  assert.equal(view.health?.status, 'passed');
  assert.equal(view.health?.checkedAt, record.checkedAt);
  assert.ok(!('filed' in (view.health ?? {})), '서버 내부 기록은 내보내지 않아요');
});

test('돌릴 테스트가 없는 폴더는 "검사할 것 없음"으로 적고 아무것도 안 올린다', async () => {
  const ws = project({ 'README.md': '# 문서뿐\n' });
  workedIn(ws);
  const { record, added } = await check(ws);
  assert.equal(record.status, 'none');
  assert.deepEqual(record.checks, []);
  assert.equal(added, 0);
});

test('깨진 폴더: 제안을 하나 올리고, 다시 검사해도 겹쳐 올리지 않고, 고쳐지면 저절로 닫는다', async () => {
  const ws = shellProject('echo "FAIL 더하기: 2 + 2 = 5"\nexit 1\n', 'sandbox3');
  const first = await check(ws);
  assert.equal(first.record.status, 'broken');
  assert.equal(first.added, 1);
  const [item] = healthItems(ws);
  assert.equal(item.title, 'sandbox3 테스트가 깨졌어요');
  assert.equal(item.source, 'health');
  assert.equal(item.status, 'open');
  assert.equal(item.workspacePath, ws);
  assert.match(item.detail, /`sh test\.sh`/);
  assert.match(item.detail, /종료 코드 1/);
  assert.match(item.detail, /FAIL 더하기: 2 \+ 2 = 5/, '실패 출력 끝부분이 들어가요');
  assert.match(item.detail, /## 할 일/);
  assert.match(item.detail, /건너뛰게\(skip\)/, '꼼수로 통과시키지 말라는 말');
  assert.equal(first.record.filed.test, item.id);

  const second = await check(ws);
  assert.equal(second.added, 0);
  assert.equal(healthItems(ws).length, 1, '같은 실패는 한 번만');

  writeFileSync(join(ws, 'test.sh'), 'exit 0\n');
  commitAll(ws, 'fix');
  const fixed = await check(ws);
  assert.equal(fixed.record.status, 'passed');
  assert.equal(fixed.closed, 1);
  assert.equal(getBacklogItem(item.id)?.status, 'dismissed', '고쳐지면 닫혀요');
  assert.equal(fixed.record.filed.test, undefined);
  assert.match(health.describeOutcome(ws, fixed), /고쳐진 제안 1개 닫음/);
});

test('시간 안에 안 끝나면 깨진 걸로 보고, 그렇다고 적는다', async () => {
  const ws = shellProject('sleep 5\n');
  const { record, added } = await check(ws, { timeoutMs: 300 });
  assert.equal(record.checks[0].status, 'timeout');
  assert.equal(record.status, 'broken');
  assert.equal(added, 1);
  assert.match(healthItems(ws)[0].detail, /시간 안에 끝나지 않았어요/);
});

test('명령을 아예 못 돌리면(127) 깨졌다고 하지 않는다 — 제안 없이 "검사 못 함"', async () => {
  const ws = project({ 'README.md': '#\n' });
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'no-such-test-runner-xyz' });
  workedIn(ws);
  const { record, added } = await check(ws);
  assert.equal(record.checks[0].status, 'error');
  assert.equal(record.status, 'error');
  assert.equal(added, 0);
});

// --- not installed is not broken ----------------------------------------------------------------

const DEPS = JSON.stringify({ name: 'x', private: true, devDependencies: { tsx: '^4.0.0' } });
const NOT_INSTALLED = '패키지가 설치되지 않아 검사를 못 돌렸어요';
/** A test script that prints these lines and fails the way `pnpm -r` does (exit 1, not 127). */
const failing = (...lines: string[]) => `cat <<'OUT'\n${lines.join('\n')}\nOUT\nexit 1\n`;

/** A committed folder tested with `sh test.sh`; node_modules (when asked) is ignored by git. */
function installProject(files: Record<string, string>, installed = false): string {
  const ws = project({ '.gitignore': 'node_modules/\n', ...files });
  if (installed) mkdirSync(join(ws, 'node_modules'));
  saveWorkspaceSettings(ws, { ...EMPTY_WORKSPACE_SETTINGS, testCommand: 'sh test.sh' });
  workedIn(ws);
  return ws;
}

test('패키지가 설치되지 않아 테스트·타입 검사를 못 돌리면 깨졌다고 하지 않는다 — 제안 없이 "검사 못 함"', async () => {
  const ws = installProject({
    'package.json': JSON.stringify({
      name: 'x',
      private: true,
      scripts: { typecheck: 'sh tc.sh' },
      devDependencies: { typescript: '^5.0.0' },
    }),
    'test.sh': failing(
      'packages/web test$ tsx --test test/*.test.ts',
      'packages/web test: sh: tsx: command not found',
      'packages/web test: spawn ENOENT',
      '[WARN]  Local package.json exists, but node_modules missing, did you mean to install?',
      '[ELIFECYCLE] Test failed.',
    ),
    // A real shell's message, turned into exit 1.
    'tc.sh': "sh -c 'no-such-tsc-xyz' || exit 1\n",
  });
  const { record, added } = await check(ws);
  assert.deepEqual(
    record.checks.map((c) => [c.kind, c.status, c.exitCode]),
    [
      ['test', 'error', 1],
      ['typecheck', 'error', 1],
    ],
  );
  assert.equal(record.status, 'error');
  assert.equal(record.note, NOT_INSTALLED);
  assert.equal(added, 0);
  assert.equal(healthItems(ws).length, 0);
});

test('타입 검사만 통과하고 테스트는 미설치로 못 돌렸으면 "통과"로 보이지 않는다', async () => {
  const ws = installProject({
    'package.json': JSON.stringify({
      name: 'x',
      private: true,
      scripts: { typecheck: 'sh tc.sh' },
      devDependencies: { tsx: '^4.0.0' },
    }),
    'test.sh': failing('sh: tsx: command not found'),
    'tc.sh': 'exit 0\n',
  });
  const { record, added } = await check(ws);
  assert.deepEqual(record.checks.map((c) => c.status), ['error', 'passed']);
  assert.equal(record.status, 'error');
  assert.equal(added, 0);
});

test('워크스페이스: 루트에 자기 패키지가 없거나, 한 패키지만 설치가 안 된 경우도 "검사 못 함"', async () => {
  const bare = installProject({
    'package.json': JSON.stringify({ name: 'x', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'test.sh': failing('packages/web test: sh: tsx: command not found'),
  });
  assert.equal((await check(bare)).record.status, 'error');

  const partial = installProject({ 'package.json': DEPS, 'test.sh': 'exit 0\n' }, true);
  mkdirSync(join(partial, 'packages', 'web'), { recursive: true });
  writeFileSync(join(partial, 'packages', 'web', 'package.json'), DEPS);
  writeFileSync(join(partial, 'test.sh'), failing('packages/web test: sh: 1: tsx: not found'));
  commitAll(partial, 'add web');
  assert.equal((await check(partial)).record.status, 'error');
  assert.equal(healthItems(bare).length + healthItems(partial).length, 0);
});

test('진짜 실패는 놓치지 않는다: 설치된 폴더의 "command not found"·없는 패키지, 미설치 폴더의 파일 import 오타·단정 실패', async () => {
  const cases: Array<[string, boolean, string]> = [
    ['설치됨 + 출력에 command not found', true, failing('sh: tsx: command not found', 'FAIL 안내 문구가 달라요')],
    ['설치됨 + 없는 패키지 이름', true, failing("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zodd'")],
    ['미설치 + 도구 문제 아닌 실패', false, failing('FAIL 더하기: 2 + 2 = 5')],
    ['미설치 + 문장 속 command not found', false, failing('FAIL expected "command not found" in the help text')],
    ['미설치 + 단정 실패', false, failing('sh: tsx: command not found', 'AssertionError [ERR_ASSERTION]: 0 !== 1')],
    // A real MODULE_NOT_FOUND from node: the project's own file, mistyped.
    ['미설치 + 파일 import 오타', false, 'node -e "require(\'./utlis\')" || exit 1\n'],
  ];
  for (const [label, installed, script] of cases) {
    const ws = installProject({ 'package.json': DEPS, 'test.sh': script }, installed);
    const { record, added } = await check(ws);
    assert.equal(record.status, 'broken', label);
    assert.equal(record.note, '', label);
    assert.equal(added, 1, label);
  }
});

test('오너가 "안 할래요" 한 실패는 계속 깨져 있어도 다시 안 올리고, 한 번 통과한 뒤 또 깨지면 새로 올린다', async () => {
  const ws = shellProject('exit 1\n');
  await check(ws);
  const [first] = healthItems(ws);
  updateBacklogStatus(first.id, 'dismissed');

  assert.equal((await check(ws)).added, 0);
  assert.equal(healthItems(ws).filter((b) => b.status === 'open').length, 0);

  writeFileSync(join(ws, 'test.sh'), 'exit 0\n');
  commitAll(ws, 'fix');
  await check(ws);
  writeFileSync(join(ws, 'test.sh'), 'exit 1\n');
  commitAll(ws, 'break again');
  assert.equal((await check(ws)).added, 1);
  assert.equal(healthItems(ws).filter((b) => b.status === 'open').length, 1);
});

test('맡기기: 제안 본문이 그대로 고치는 작업의 지시가 된다', async () => {
  const ws = shellProject('echo "boom"\nexit 1\n');
  await check(ws);
  const [item] = healthItems(ws);
  const res = await app.inject({ method: 'POST', url: `/api/backlog/${item.id}/queue` });
  assert.equal(res.statusCode, 201, res.body);
  const task = getTask((res.json() as { id: string }).id)!;
  assert.equal(task.workspacePath, ws);
  assert.ok(task.prompt.startsWith(`${basename(ws)} 테스트가 깨졌어요\n\n`));
  assert.match(task.prompt, /boom/);
  // Now the folder has work waiting — no check until it is done.
  assert.equal((await health.checkFolderHealth(ws)).kind, 'skipped');
});

test('package.json에 typecheck 스크립트가 있으면 같은 방식으로 돌리고, 없거나 빈 껍데기면 건너뛴다', async () => {
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: 'x', private: true, scripts });
  const ws = project({
    'package.json': pkg({ test: 'node pass.js', typecheck: 'node tc.js' }),
    'pass.js': 'console.log("ok");\n',
    'tc.js': 'console.error("src/a.ts(1,7): error TS2322: Type string is not assignable to type number.");\nprocess.exit(2);\n',
  });
  workedIn(ws);
  assert.equal(health.detectTypecheckCommand(ws), 'npm run typecheck');
  const { record, added } = await check(ws);
  assert.deepEqual(
    record.checks.map((c) => [c.kind, c.command, c.status]),
    [
      ['test', 'npm test', 'passed'],
      ['typecheck', 'npm run typecheck', 'failed'],
    ],
  );
  assert.equal(record.status, 'broken');
  assert.equal(added, 1);
  const [item] = healthItems(ws);
  assert.equal(item.title, `${basename(ws)} 타입 검사가 깨졌어요`);
  assert.match(item.detail, /TS2322/);
  assert.match(item.detail, /@ts-ignore/);

  const placeholder = project({ 'package.json': pkg({ typecheck: 'echo skip' }) });
  assert.equal(health.detectTypecheckCommand(placeholder), null);
  const none = project({ 'package.json': pkg({ test: 'node t.js' }) });
  assert.equal(health.detectTypecheckCommand(none), null);
  const pnpm = project({ 'package.json': pkg({ typecheck: 'tsc --noEmit' }), 'pnpm-lock.yaml': '' });
  assert.equal(health.detectTypecheckCommand(pnpm), 'pnpm run typecheck');
});

test('검사하면서 파일이 바뀌면 되돌리지 않고 "검사하면서 파일이 바뀌었어요"로 적어만 둔다', async () => {
  const ws = shellProject('echo "생성됨" >> README.md\necho x > made-by-test.txt\nexit 0\n');
  const { record } = await check(ws);
  assert.equal(record.status, 'passed');
  assert.equal(record.note, '검사하면서 파일이 바뀌었어요 · 검사하면서 새 파일이 생겼어요');
  assert.match(readFileSync(join(ws, 'README.md'), 'utf8'), /생성됨/, '되돌리지 않아요');
  assert.ok(existsSync(join(ws, 'made-by-test.txt')));
});

test('검사 중 이 폴더에 새 작업이 들어오면 그 자리에서 멈추고 아무것도 적지 않는다', async () => {
  const ws = shellProject('sleep 30\nexit 1\n');
  const started = Date.now();
  const pending = health.checkFolderHealth(ws, { watchMs: 50 });
  setTimeout(() => workedIn(ws, 'pending'), 400);
  const outcome = await pending;
  assert.deepEqual(outcome, { kind: 'cancelled', reason: '이 폴더에 새 작업이 들어와서 검진을 멈췄어요' });
  assert.ok(Date.now() - started < 10_000, `30초 테스트를 기다리지 않아요 (${Date.now() - started}ms)`);
  assert.equal(getFolderHealth(ws), null);
  assert.equal(healthItems(ws).length, 0);
});

test('없어진 폴더는 검진 대상이 아니고, 검진하는 사이 없어지면 아무것도 적거나 올리지 않는다 (M60)', async () => {
  const gone = shellProject('exit 1\n', 'gone');
  rmSync(gone, { recursive: true, force: true });
  assert.ok(!health.healthCandidates().includes(gone), '작업 기록에는 남아 있어도 폴더가 없으면 빼요');

  // The suite deletes its own folder and fails — as a temp folder cleaned up mid-run would.
  const vanishing = shellProject('rm -rf "$PWD"\nexit 1\n', 'vanishing');
  // 폴더가 통째로 사라진 상황을 흉내 낸다 — 격리 안에서는 .git 때문에 다 지워지지 않는다.
  process.env.AITEAM_SANDBOX = 'off';
  const outcome = await health.checkFolderHealth(vanishing, { watchMs: 50 }).finally(() => delete process.env.AITEAM_SANDBOX);
  assert.ok(outcome.kind === 'skipped' || outcome.kind === 'cancelled', JSON.stringify(outcome));
  assert.equal(getFolderHealth(vanishing), null, '기록을 남기지 않는다');
  assert.equal(healthItems(vanishing).length, 0, '깨졌다고 제안을 올리지 않는다');
});

test('밖에서 멈추라고 하면(서버 종료 등) 바로 멈춘다', async () => {
  const ws = shellProject('sleep 30\n');
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  const started = Date.now();
  const outcome = await health.checkFolderHealth(ws, { signal: abort.signal });
  assert.equal(outcome.kind, 'cancelled');
  assert.ok(Date.now() - started < 10_000);
  assert.equal(getFolderHealth(ws), null);
});
