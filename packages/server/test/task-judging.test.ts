import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M59 작업 판정: the team is sized on the owner's own words, a request that
 * names the exact place goes to one engineer, names are not keywords, 혼자
 * 빠르게 means one engineer, and the submit-time check says what the team
 * cannot do. Pure functions — no engine, no session.
 */

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-task-judging-')), 'test.sqlite');
delete process.env.GITHUB_TOKEN;
delete process.env.GH_TOKEN;

const { formatReviewComments } = await import('@aiteam/shared');
const { planTask, planForTask, presetForTask } = await import('../src/presets/compose.js');
const { findCodeRefs, isPinpointRequest, stripCodeRefs } = await import('../src/presets/signals.js');
const { githubEnabled } = await import('../src/git/github.js');
const { precheckRequest, previewTask } = await import('../src/presets/precheck.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { buildFollowUpPrompt, followUpRequestOf } = await import('../src/orchestrator/followup.js');

const stagesOf = (request: string, opts = {}) => planTask(request, opts).preset.stages.map((s) => s.stage);
const codes = (text: string, opts = {}) => precheckRequest(text, opts).map((w) => w.code);

/* ------------------------------ pinpoint requests ------------------------------ */

const PINPOINT =
  'hooks/session-end.js 228행의 gh repo sync 블록을 지우고, 232~245행에 있는 git push 호출에 -u 플래그를 추가해서 upstream tracking이 설정되게 해줘. 다른 곳은 건드리지 말고 테스트만 돌려서 확인해줘.';

test('파일·줄을 콕 집은 지시는 길어도 엔지니어 한 명이 하고, 파일 이름의 session 때문에 보안 점검이 붙지 않는다', () => {
  assert.ok(PINPOINT.length > 120, '예전 기준이면 보통 크기(기획자+팀장)였을 길이');
  const plan = planTask(PINPOINT);
  assert.equal(plan.size, 'small');
  assert.deepEqual(plan.preset.stages.map((s) => s.stage), ['backend']);
  assert.match(plan.reason, /콕 집어/);
});

test('줄 번호 표기: 228행 · 228번째 줄 · line 228 · lines 228-245 · L228 · 파일:228', () => {
  for (const t of ['228행 고쳐줘', '228번째 줄', 'line 228', 'lines 228-245', 'L228 확인', 'src/a.ts:228']) {
    assert.ok(findCodeRefs(t).lines, t);
  }
  assert.ok(!findCodeRefs('three lines of text').lines);
  assert.ok(!findCodeRefs('줄을 3개 추가해줘').lines);
});

test('함수() 이름이나 파일 경로를 짚어도 정확한 지시다 — 기술 이름(Node.js)은 파일이 아니다', () => {
  assert.ok(isPinpointRequest('handleSubmit() 안에서 빈 값이면 멈추게 해줘'));
  assert.ok(isPinpointRequest('src/api/client.ts 의 재시도 횟수를 3번으로'));
  assert.deepEqual(findCodeRefs('Node.js로 서버를 만들어줘').files, []);
  assert.ok(!isPinpointRequest('Node.js와 Vue.js로 할 일 앱'));
  // Four files is spread-out work, not a pinpoint.
  assert.ok(!isPinpointRequest('a.ts, b.ts, c.ts, d.ts 전부 정리해줘'));
});

test('이름을 빼고 읽어도 진짜 보안 단어는 그대로 걸린다', () => {
  const stages = stagesOf('auth.ts 40행의 로그인 토큰 검증이 만료를 안 봐요. 고쳐줘');
  assert.deepEqual(stages, ['backend', 'security']);
  assert.ok(!/session/.test(stripCodeRefs('session-end.js 228행')));
});

test('구조를 바꾸는 말이 있으면 위치를 짚어도 한 명이 아니라 기획·검토가 붙는다', () => {
  // M60: 신호 하나라 전체 팀(large)이 아니라 보통 크기.
  assert.equal(planTask('src/db/index.ts 전체를 리팩터링해줘').size, 'medium');
  // …but a folder or file NAMED like that is not the request.
  assert.equal(planTask('migrations/001_init.sql 12행 오타 고쳐줘').size, 'small');
});

test('지정한 파일이 화면 쪽이면 화면 담당이, 서버 쪽이면 서버 담당이 맡는다', () => {
  assert.deepEqual(stagesOf('대시보드의 components/Header.tsx 12행 버튼 색을 바꿔줘'), ['frontend']);
  assert.deepEqual(stagesOf('server/routes/tasks.ts 88행 상태 코드를 409로'), ['backend']);
});

/* ---------------------------- deliverable wording ---------------------------- */

test('"플러그인"이라는 단어만으로 팀이 붙지 않는다 — 새로 만들 때만', () => {
  const followUp = 'memory-keeper 플러그인 연결해서 커밋 푸시해줘';
  assert.equal(planTask(followUp).size, 'small');
  assert.deepEqual(stagesOf(followUp), ['backend']);
  // 새로 만드는 건 한 명 일이 아니지만, 신호 하나라 전체 팀까지는 아니다 (M60).
  for (const p of ['클로드 코드 플러그인을 만들어줘', '새 플러그인 하나 만들어줘', 'CLI 도구를 만들어줘', 'build a VS Code extension']) {
    assert.equal(planTask(p).size, 'medium', p);
  }
});

/* ------------------------------- 혼자 빠르게 ------------------------------- */

test('혼자 빠르게: 크기와 상관없이 담당 한 명, 일의 종류에 맞는 담당', () => {
  assert.deepEqual(stagesOf('캘린더 웹사이트를 만들어줘. 일정 추가/삭제하고 월별로 볼 수 있게.', { solo: true }), ['backend']);
  assert.deepEqual(stagesOf('로그인 화면 레이아웃을 반응형으로 다시 짜줘', { solo: true }), ['frontend']);
  assert.deepEqual(stagesOf('eslint 설정이 깨졌어 고쳐줘', { solo: true }), ['devops']);
  // No security pass, even on wording that would earn one.
  assert.deepEqual(stagesOf('결제 페이지를 만들어줘', { solo: true }), ['frontend']);
  assert.match(planTask('아무 일', { solo: true }).reason, /혼자 빠르게/);
});

test('혼자 빠르게 + 계획 먼저: 기획자가 계획을 세우고 담당 한 명이 그 계획대로 — 그 뒤는 없다', () => {
  const plan = planTask('사용자 API에 필터를 추가해줘', { solo: true, planFirst: true });
  assert.deepEqual(plan.preset.stages.map((s) => s.stage), ['pm', 'backend']);
  assert.deepEqual(plan.preset.stages[1].consumes, ['plan']);
  assert.match(plan.reason, /계획/);
  assert.match(plan.preset.name, /^auto-backend-solo-plan$/);
});

test('이름으로 고른 팀 구성은 혼자 빠르게로 바뀌지 않는다', () => {
  const task = { prompt: '아무 일', preset: 'feature-dev', solo: true };
  assert.deepEqual(presetForTask(task), resolvePreset('feature-dev'));
  assert.equal(presetForTask({ prompt: 'x', preset: 'no-such-preset' }), undefined);
});

/* --------------------------- follow-ups: new words only --------------------------- */

const LONG_PARENT = {
  id: 'p',
  title: '',
  prompt: `인증 시스템 전체를 리팩터링해줘. ${'세부 요구사항이 아주 많아요. '.repeat(40)}`,
  preset: 'auto',
  workspacePath: '/w',
  priority: 0,
  position: 0,
  status: 'completed' as const,
  runId: null,
  parentTaskId: null,
  engine: 'claude' as const,
  createdAt: '',
  updatedAt: '',
};

test('이어서 작업은 새로 쓴 요청만으로 판정한다 — 앞에 붙은 이전 맥락은 크기에 안 들어간다', () => {
  const request = 'memory-keeper 플러그인 연결해서 커밋해줘';
  const prompt = buildFollowUpPrompt(LONG_PARENT, request);
  assert.ok(prompt.length > 600);

  const judged = planForTask({ prompt, request, preset: 'auto' });
  assert.deepEqual(judged.preset.stages.map((s) => s.stage), ['backend']);
  assert.match(judged.reason, /^이어서 하는 일이라 새로 적은 요청만/);

  // Without the stored request the whole prompt is judged — the old behaviour.
  assert.equal(planForTask({ prompt, preset: 'auto' }).size, 'large');
});

test('고친 이어서 작업의 요청은 "이번에 추가로" 제목 뒤에서 다시 찾는다', () => {
  const prompt = buildFollowUpPrompt(LONG_PARENT, '알림 기능도 넣어줘');
  assert.equal(followUpRequestOf(prompt), '알림 기능도 넣어줘');
  assert.equal(followUpRequestOf(prompt.replace('알림 기능도', '다크 모드도')), '다크 모드도 넣어줘');
  assert.equal(followUpRequestOf('처음부터 새로 쓴 요청'), null);
});

test('줄 코멘트 반영은 코멘트 단 파일 쪽 담당 한 명', () => {
  const ui = formatReviewComments([
    { file: 'packages/web/src/App.tsx', line: 12, side: 'new', lineText: 'const token = session.id', text: '이름 바꿔 주세요' },
  ]);
  assert.deepEqual(stagesOf(ui, { solo: true }), ['frontend']);
  const server = formatReviewComments([
    { file: 'src/http/routes/tasks.ts', line: 30, side: 'new', lineText: 'return 400', text: '409로 바꿔 주세요' },
  ]);
  assert.deepEqual(stagesOf(server, { solo: true }), ['backend']);
});

/* ----------------------------- submit-time check ----------------------------- */

test('점검: 푸시를 시키면 걸리고, 코드 속 git push나 푸시 알림·array.push는 안 걸린다', () => {
  assert.deepEqual(codes('memory-keeper 플러그인 연결해서 커밋 푸시해줘'), ['push']);
  assert.deepEqual(codes('`git push` 해줘'), ['push']);
  assert.deepEqual(codes('커밋하고 push까지 해줘'), ['push']);
  assert.deepEqual(codes('깃허브에 올려줘'), ['push']);
  assert.deepEqual(codes(PINPOINT), [], '고칠 코드 안의 git push는 시키는 게 아니다');
  assert.deepEqual(codes('푸시 알림 기능을 추가해줘'), []);
  assert.deepEqual(codes('todos.push(item) 부분에서 중복을 막아줘'), []);
  assert.deepEqual(codes('push.ts 12행 오타 고쳐줘'), []);
});

test('점검: 푸시 경고는 GitHub 연결에 맞춰 안내한다 — 없으면 직접 올리라고, 있으면 PR로 올려 준다고', () => {
  // The token comes from the repo's .env at load, so the main checkout has one
  // and a fresh worktree does not: check the sentence that matches this machine.
  const [w] = precheckRequest('커밋 푸시해줘');
  assert.equal(w.code, 'push');
  assert.match(w.message, githubEnabled() ? /PR로 올려/ : /직접 올려/);
});

test('점검: 배포·비밀값·인터넷', () => {
  assert.deepEqual(codes('다 되면 배포까지 해줘'), ['deploy']);
  assert.deepEqual(codes('npm publish 해줘'), ['deploy']);
  assert.deepEqual(codes('vercel에 올려줘'), ['deploy']);
  assert.deepEqual(codes('배포 설정 파일의 오타를 고쳐줘'), []);
  assert.deepEqual(codes('릴리스 노트 화면을 만들어줘'), []);

  assert.deepEqual(codes('OpenAI API 키 넣어서 연결해줘'), ['secret']);
  assert.deepEqual(codes('.env 파일에 토큰 적어줘'), ['secret']);
  assert.deepEqual(codes('.env.example 파일을 만들어줘'), []);

  assert.deepEqual(codes('구글에서 검색해서 최신 버전 알려줘'), ['internet']);
  assert.deepEqual(codes('DB에서 검색해서 목록을 보여줘'), []);
});

test('점검: 허용 목록 밖 명령은 Claude 엔진일 때 알려준다 — 허용된 명령과 Codex는 조용하다', () => {
  const brew = precheckRequest('brew install ffmpeg 해서 영상 변환 기능 만들어줘', { engine: 'claude', workspacePath: '/w' });
  assert.deepEqual(brew.map((w) => w.code), ['command']);
  assert.match(brew[0].message, /"brew" 명령은 팀이 쓸 수 없어요/);

  assert.deepEqual(codes('`npm test` 실행해서 깨진 거 고쳐줘', { engine: 'claude', workspacePath: '/w' }), []);
  assert.deepEqual(codes('brew install ffmpeg 해줘', { engine: 'codex' }), []);

  const outside = precheckRequest('`rm -rf ~/Downloads/tmp` 실행해줘', { engine: 'claude', workspacePath: '/w' });
  assert.deepEqual(outside.map((w) => w.code), ['command']);
  assert.match(outside[0].message, /작업 폴더 밖/);
  // "SSH 키" talks about a tool; only lower-case command names count.
  assert.deepEqual(codes('SSH 키 등록 화면을 만들어줘', { engine: 'claude' }), []);
});

test('미리보기: 자동이면 스케줄러와 같은 판정, 이름으로 고르면 그 구성 그대로 — 경고는 둘 다', () => {
  const auto = previewTask({ prompt: '커밋 푸시해줘', solo: true, engine: 'claude' });
  assert.deepEqual(auto.stages, ['backend']);
  assert.deepEqual(auto.warnings.map((w) => w.code), ['push']);
  assert.match(auto.reason, /혼자 빠르게/);

  const named = previewTask({ prompt: '커밋 푸시해줘', preset: 'build-fix', solo: true });
  assert.deepEqual(named.stages, resolvePreset('build-fix')!.stages.map((s) => s.stage));
  assert.equal(named.kind, null);
  assert.deepEqual(named.warnings.map((w) => w.code), ['push']);
});
