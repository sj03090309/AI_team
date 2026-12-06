import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkspaceSettingsView } from '@aiteam/shared';

/**
 * M56 ⑨ 폴더별 준비 설정 + ⑥ 실행 화면 전/후 캡처. The pure parts, the
 * process-running parts with every OS call mocked (no shell for captures, no
 * browser ever), the routes, and one fake-engine pipeline that really runs a
 * setup command and reads back what the stages were told.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-wsset-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;

const shared = await import('@aiteam/shared');
const { checkPreviewUrl, checkWorkspaceCommand, checkWorkspaceSettings, EMPTY_WORKSPACE_SETTINGS } = shared;
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { getRun } = await import('../src/db/runs.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { saveWorkspaceSettings, getWorkspaceSettings } = await import('../src/db/workspace-settings.js');
const { appendFolderSettings, renderFolderSettingsForPrompt, runSetupCommand, RULES_HEADING, TEST_HEADING } =
  await import('../src/orchestrator/folder-prep.js');
const { outputTail } = await import('../src/orchestrator/owner-commands.js');
const capture = await import('../src/orchestrator/capture.js');

const app = Fastify();
registerHttpRoutes(app);
await app.ready();

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-wsset-ws-'));
  git(cwd, 'init', '-q', '.');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

const fields = (over: Partial<typeof EMPTY_WORKSPACE_SETTINGS> = {}) => ({ ...EMPTY_WORKSPACE_SETTINGS, ...over });

// --- validation (shared) -------------------------------------------------------

test('명령 검사: 한 줄이면 통과, 줄바꿈·제어 문자·너무 긴 명령은 막는다', () => {
  assert.equal(checkWorkspaceCommand(''), null);
  assert.equal(checkWorkspaceCommand('pnpm install && pnpm build'), null);
  assert.match(checkWorkspaceCommand('pnpm install\nrm -rf /') ?? '', /한 줄/);
  assert.match(checkWorkspaceCommand('a\u0007b') ?? '', /한 줄/);
  assert.match(checkWorkspaceCommand('x'.repeat(501)) ?? '', /500자/);
});

test('미리보기 주소 검사: 이 컴퓨터 주소만, http(s)만', () => {
  for (const ok of ['', 'http://localhost:5600', 'http://127.0.0.1:3000/app?x=1', 'https://[::1]:8443', 'http://my-app.localhost']) {
    assert.equal(checkPreviewUrl(ok), null, ok);
  }
  for (const bad of ['https://example.com', 'file:///etc/passwd', 'localhost:5600', 'http://localhost.evil.com', 'javascript:alert(1)']) {
    assert.ok(checkPreviewUrl(bad), bad);
  }
  assert.match(checkPreviewUrl('http://localhost:70000') ?? '', /포트/);
});

test('설정 전체 검사: 미리보기 명령과 주소는 함께 적어야 한다', () => {
  assert.deepEqual(checkWorkspaceSettings(fields()), {});
  assert.ok(checkWorkspaceSettings(fields({ previewCommand: 'pnpm dev' })).previewUrl);
  assert.ok(checkWorkspaceSettings(fields({ previewUrl: 'http://localhost:1' })).previewCommand);
  assert.deepEqual(checkWorkspaceSettings(fields({ previewCommand: 'pnpm dev', previewUrl: 'http://localhost:1' })), {});
  assert.ok(checkWorkspaceSettings(fields({ rules: 'x'.repeat(4001) })).rules);
});

// --- settings -> prompt text -------------------------------------------------

test('규칙은 모든 단계에, 테스트 명령은 코드를 만지는 단계와 팀장에게만', () => {
  const s = { rules: '  한국어 주석만 써요  ', testCommand: 'pnpm test' };
  const pm = renderFolderSettingsForPrompt(s, 'pm');
  assert.ok(pm.startsWith(RULES_HEADING));
  assert.ok(pm.includes('한국어 주석만 써요'));
  assert.ok(!pm.includes(TEST_HEADING));
  for (const stage of ['backend', 'frontend', 'devops', 'qa']) {
    const text = renderFolderSettingsForPrompt(s, stage);
    assert.ok(text.includes('이 폴더의 테스트 명령: `pnpm test`'), stage);
    assert.ok(text.includes('끝내기 전에 돌려서 통과시키세요'), stage);
  }
  assert.ok(renderFolderSettingsForPrompt(s, 'techlead').includes('`pnpm test`'));
  assert.equal(renderFolderSettingsForPrompt({ rules: '', testCommand: '' }, 'backend'), '');
  assert.equal(appendFolderSettings('본문', { rules: '', testCommand: 'x' }, 'pm'), '본문');
  assert.equal(appendFolderSettings('본문', { rules: '규칙', testCommand: '' }, 'pm'), `본문\n\n${RULES_HEADING}\n규칙`);
});

// --- setup command (mocked shell) --------------------------------------------

function fakeDeps(over: Partial<import('../src/orchestrator/owner-commands.js').ProcDeps> = {}) {
  const calls: string[] = [];
  const deps: import('../src/orchestrator/owner-commands.js').ProcDeps = {
    runShell: async (cmd) => {
      calls.push(`shell:${cmd}`);
      return { code: 0, timedOut: false, output: '' };
    },
    startShell: (cmd) => {
      calls.push(`start:${cmd}`);
      return { exited: () => false, output: () => '', stop: async () => void calls.push('stop') };
    },
    runFile: async (file) => {
      calls.push(`file:${file}`);
      return { code: 0, timedOut: false, output: '' };
    },
    probe: async () => false,
    exists: () => false,
    sleep: async () => {},
    ...over,
  };
  return { deps, calls };
}

test('준비 명령: 없으면 아무것도 안 돌리고, 실패하면 이유와 마지막 출력을 돌려준다', async () => {
  const { deps, calls } = fakeDeps();
  assert.deepEqual(await runSetupCommand('  ', '/tmp', deps), { ok: true, ran: false });
  assert.equal(calls.length, 0);
  assert.deepEqual(await runSetupCommand('pnpm install', '/tmp', deps), { ok: true, ran: true });

  const failing = fakeDeps({
    runShell: async () => ({ code: 1, timedOut: false, output: `${'x'.repeat(2000)}\nERR_PNPM_NO_LOCKFILE 잠금 파일 없음` }),
  });
  const failed = await runSetupCommand('pnpm install', '/tmp', failing.deps);
  assert.equal(failed.ok, false);
  assert.ok(!failed.ok && failed.reason.includes('종료 코드 1'));
  assert.ok(!failed.ok && failed.reason.includes('ERR_PNPM_NO_LOCKFILE'));
  assert.ok(!failed.ok && failed.reason.length < 900, '출력은 꼬리만');

  const slow = fakeDeps({ runShell: async () => ({ code: null, timedOut: true, output: '' }) });
  const timedOut = await runSetupCommand('sleep 999', '/tmp', slow.deps, 60_000);
  assert.ok(!timedOut.ok && timedOut.reason.includes('1분 안에 끝나지 않아'));
});

test('outputTail: 짧으면 그대로, 길면 끝부분만', () => {
  assert.equal(outputTail('  hi \r\n'), 'hi');
  const tail = outputTail('a'.repeat(1000) + 'END', 10);
  assert.ok(tail.startsWith('…') && tail.endsWith('END') && tail.length <= 11);
});

// --- capture (mocked processes, never a browser) ------------------------------

test('브라우저 고르기: 덮어쓰기 경로 → 후보 순서, 없으면 null', () => {
  const list = capture.browserCandidates('/Users/me');
  assert.equal(list[0], '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.ok(list.some((p) => p.includes('Chromium')) && list.some((p) => p.includes('Microsoft Edge')));
  assert.ok(list.includes('/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  const has = (set: string[]) => (p: string) => set.includes(p);
  assert.equal(capture.pickBrowser(list, has([list[2], list[1]]), ''), list[1]);
  assert.equal(capture.pickBrowser(list, has(['/opt/x', list[1]]), '/opt/x'), '/opt/x');
  assert.equal(capture.pickBrowser(list, has([]), '/opt/missing'), null);
});

test('스크린샷 인자: headless, 크기, 전용 프로필, 주소는 마지막 인자 하나', () => {
  const args = capture.screenshotArgs('http://localhost:5600', '/d/before.png', '/tmp/prof');
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--screenshot=/d/before.png'));
  assert.ok(args.includes('--window-size=1280,800'));
  assert.ok(args.includes('--hide-scrollbars'));
  assert.ok(args.includes('--user-data-dir=/tmp/prof'));
  assert.equal(args.at(-1), 'http://localhost:5600');
});

test('캡처 경로: 실행 번호·종류가 이상하면 null (경로 탈출 차단)', () => {
  assert.ok(capture.capturePath('abc-123', 'before')?.endsWith(join('captures', 'abc-123', 'before.png')));
  assert.equal(capture.capturePath('../etc', 'before'), null);
  assert.equal(capture.capturePath('abc', '../../x'), null);
  assert.equal(capture.capturePath('abc', 'middle'), null);
  assert.equal(capture.previewConfigured({ previewCommand: 'pnpm dev', previewUrl: 'https://example.com' }), false);
  assert.equal(capture.previewConfigured({ previewCommand: 'pnpm dev', previewUrl: 'http://localhost:1' }), true);
});

const PREVIEW = { previewCommand: 'pnpm dev', previewUrl: 'http://localhost:5999' };

test('캡처: 브라우저가 없으면 아무것도 띄우지 않고 건너뛴다', async () => {
  const { deps, calls } = fakeDeps();
  const out = await capture.captureRunScreen({ runId: 'run-nobrowser', kind: 'before', cwd: '/tmp', ...PREVIEW, deps });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, []);
});

test('캡처: 주소에서 이미 뭔가 응답하면 다른 프로그램이라 보고 건너뛴다', async () => {
  const { deps, calls } = fakeDeps({ exists: () => true, probe: async () => true });
  const out = await capture.captureRunScreen({ runId: 'run-busy', kind: 'before', cwd: '/tmp', ...PREVIEW, deps });
  assert.ok(!out.ok && out.reason.includes('이미 다른 프로그램'));
  assert.ok(!calls.some((c) => c.startsWith('start:')));
});

test('캡처: 띄우고 → 응답을 기다리고 → 찍고 → 반드시 끈다', async () => {
  let probes = 0;
  const { deps, calls } = fakeDeps({
    exists: (p) => p.includes('Google Chrome'),
    // Not up before start; answers on the third look after starting.
    probe: async () => ++probes >= 4,
    runFile: async (file, args) => {
      calls.push(`file:${file}`);
      const shot = args.find((a) => a.startsWith('--screenshot='))!.slice('--screenshot='.length);
      writeFileSync(shot, 'PNGDATA');
      return { code: 0, timedOut: false, output: '' };
    },
  });
  const out = await capture.captureRunScreen({ runId: 'run-ok', kind: 'after', cwd: '/w', ...PREVIEW, deps });
  assert.ok(out.ok, JSON.stringify(out));
  assert.deepEqual(calls, ['start:pnpm dev', 'file:/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'stop']);
  assert.equal(readFileSync(capture.capturePath('run-ok', 'after')!, 'utf8'), 'PNGDATA');
  assert.deepEqual(capture.listRunCaptures('run-ok').map((c) => c.kind), ['after']);
});

test('캡처: 응답이 끝내 없거나 명령이 먼저 죽어도 끄고 조용히 건너뛴다', async () => {
  const never = fakeDeps({ exists: () => true });
  const out = await capture.captureRunScreen({
    runId: 'run-never', kind: 'before', cwd: '/w', ...PREVIEW, deps: never.deps, readyTimeoutMs: 5,
  });
  assert.ok(!out.ok && out.reason.includes('응답하지 않았어요'));
  assert.equal(never.calls.at(-1), 'stop');

  const died = fakeDeps({
    exists: () => true,
    startShell: () => ({ exited: () => true, output: () => 'EADDRINUSE', stop: async () => void died.calls.push('stop') }),
  });
  const out2 = await capture.captureRunScreen({ runId: 'run-died', kind: 'before', cwd: '/w', ...PREVIEW, deps: died.deps });
  assert.ok(!out2.ok && out2.reason.includes('EADDRINUSE'));
  assert.equal(died.calls.at(-1), 'stop');

  const noShot = fakeDeps({ exists: () => true, probe: (() => { let n = 0; return async () => ++n > 1; })() });
  const out3 = await capture.captureRunScreen({ runId: 'run-noshot', kind: 'before', cwd: '/w', ...PREVIEW, deps: noShot.deps });
  assert.ok(!out3.ok && out3.reason.includes('화면을 찍지 못했어요'));
  assert.deepEqual(capture.listRunCaptures('run-noshot'), []);
});

// --- routes --------------------------------------------------------------------

test('GET/PUT /api/workspace-settings: 기본은 빈 값, 저장 후 다시 읽힌다, CLAUDE.md 여부를 알려준다', async () => {
  const ws = initWorkspace();
  writeFileSync(join(ws, 'CLAUDE.md'), '# rules');

  const empty = await app.inject({ method: 'GET', url: `/api/workspace-settings?path=${encodeURIComponent(ws)}` });
  assert.equal(empty.statusCode, 200, empty.body);
  const v0 = empty.json() as WorkspaceSettingsView;
  assert.equal(v0.settings.setupCommand, '');
  assert.equal(v0.settings.updatedAt, null);
  assert.deepEqual(v0.guides, { claudeMd: true, agentsMd: false });

  const put = await app.inject({
    method: 'PUT',
    url: '/api/workspace-settings',
    payload: { path: `${ws}/`, setupCommand: ' pnpm install ', testCommand: 'pnpm test', rules: '주석은 한국어로' },
  });
  assert.equal(put.statusCode, 200, put.body);
  const v1 = put.json() as WorkspaceSettingsView;
  assert.equal(v1.settings.setupCommand, 'pnpm install');
  assert.equal(v1.settings.workspacePath, ws);
  assert.ok(v1.settings.updatedAt);

  // A partial PUT keeps the rest.
  const partial = await app.inject({
    method: 'PUT',
    url: '/api/workspace-settings',
    payload: { path: ws, previewCommand: 'pnpm dev', previewUrl: 'http://localhost:5600' },
  });
  assert.equal(partial.statusCode, 200, partial.body);
  assert.equal(getWorkspaceSettings(ws).rules, '주석은 한국어로');
  assert.equal(getWorkspaceSettings(ws).previewUrl, 'http://localhost:5600');
});

test('PUT /api/workspace-settings: 잘못된 주소·여러 줄 명령·없는 폴더·git 아닌 폴더는 400', async () => {
  const ws = initWorkspace();
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/workspace-settings', payload });
  const badUrl = await put({ path: ws, previewCommand: 'pnpm dev', previewUrl: 'https://example.com' });
  assert.equal(badUrl.statusCode, 400);
  assert.ok((badUrl.json() as { fields: Record<string, string> }).fields.previewUrl);
  assert.equal((await put({ path: ws, setupCommand: 'a\nb' })).statusCode, 400);
  assert.equal((await put({ path: ws, previewCommand: 'pnpm dev' })).statusCode, 400);
  assert.equal((await put({ path: join(ws, 'nope') })).statusCode, 400);
  assert.equal((await put({ path: 'relative/path' })).statusCode, 400);
  assert.equal((await put({ path: mkdtempSync(join(tmpdir(), 'aiteam-nogit-')) })).statusCode, 400);
  assert.equal((await put({ path: ws, rules: 'x'.repeat(4001) })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: '/api/workspace-settings' })).statusCode, 400);
  assert.equal(getWorkspaceSettings(ws).updatedAt, null, '실패한 저장은 아무것도 남기지 않는다');
});

test('GET /api/runs/:id/captures(/:kind.png): 목록과 이미지, 이상한 이름은 거절', async () => {
  const runDir = join(capture.capturesRoot(), 'run-served');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'before.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const list = await app.inject({ method: 'GET', url: '/api/runs/run-served/captures' });
  assert.equal(list.statusCode, 200);
  const captures = (list.json() as { captures: Array<{ kind: string; capturedAt: string }> }).captures;
  assert.deepEqual(captures.map((c) => c.kind), ['before']);

  const img = await app.inject({ method: 'GET', url: '/api/runs/run-served/captures/before.png' });
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.equal(img.rawPayload.length, 4);

  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-served/captures/after.png' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-served/captures/db.sqlite' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/run-served/captures/..%2F..%2Fdb.sqlite' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/runs/..%2F..%2Fx/captures' })).statusCode, 400);
  const none = await app.inject({ method: 'GET', url: '/api/runs/run-nothing/captures' });
  assert.deepEqual((none.json() as { captures: unknown[] }).captures, []);
});

// --- the pipeline, with the fake engine ----------------------------------------

const preset = resolvePreset('build-fix')!; // pm -> devops -> techlead

test('처음 시작한 실행: 준비 명령이 작업 폴더에서 돌고, 규칙·테스트 명령이 단계 프롬프트에 들어간다; 재개 땐 준비를 다시 안 한다', async () => {
  const ws = initWorkspace();
  saveWorkspaceSettings(ws, fields({
    setupCommand: 'echo ready >> setup.txt',
    // Not `pnpm test`: the server now runs this itself (M59 test gate), and in a
    // folder without package.json pnpm walks up to the nearest one.
    testCommand: 'echo tests-ok',
    rules: '절대 README를 지우지 마세요',
  }));
  writeFileSync(promptLog, '');
  const prompt = '준비 설정 확인';
  const run = createRun({ task: prompt, preset, tokenBudget: 200_000 });
  const args = { runId: run.id, task: prompt, preset, workspacePath: ws };

  process.env.AITEAM_TEST_RL_STAGE = 'devops';
  try {
    assert.equal((await runPipeline(args)).status, 'paused');
  } finally {
    delete process.env.AITEAM_TEST_RL_STAGE;
  }
  assert.equal((await runPipeline(args)).status, 'completed');

  assert.equal(readFileSync(join(ws, 'setup.txt'), 'utf8'), 'ready\n', '재개 때는 준비 명령을 다시 돌리지 않는다');
  // Fenced into the baseline commit, not an agent's.
  assert.ok(git(ws, 'log', '--format=%s', '--', 'setup.txt').includes('[aiteam] baseline'));

  const log = readFileSync(promptLog, 'utf8');
  const sections = log.split('=== ').filter(Boolean);
  const pm = sections.find((s) => s.startsWith('pm\n'))!;
  const devops = sections.filter((s) => s.startsWith('devops\n')).at(-1)!;
  assert.ok(pm.includes(RULES_HEADING) && pm.includes('절대 README를 지우지 마세요'));
  assert.ok(!pm.includes('`echo tests-ok`'));
  assert.ok(devops.includes(RULES_HEADING) && devops.includes('이 폴더의 테스트 명령: `echo tests-ok`'));
});

test('준비 명령이 실패하면 실행이 실패하고, 이유에 명령과 마지막 출력이 남는다', async () => {
  const ws = initWorkspace();
  saveWorkspaceSettings(ws, fields({ setupCommand: 'echo 설치가-안-돼요 >&2; exit 3' }));
  const run = createRun({ task: '준비 실패', preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: '준비 실패', preset, workspacePath: ws });
  assert.equal(result.status, 'failed');
  const reason = getRun(run.id)!.lastPauseReason ?? '';
  assert.ok(reason.includes('준비 명령'), reason);
  assert.ok(reason.includes('종료 코드 3'), reason);
  assert.ok(reason.includes('설치가-안-돼요'), reason);
  assert.ok(!existsSync(join(ws, 'pm.txt')), '어떤 단계도 시작하지 않았다');
});
