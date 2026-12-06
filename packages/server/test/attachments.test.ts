import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * M59 사진 첨부: pictures handed over with a task — checked by their bytes,
 * kept next to the database (never in the owner's repo), served back with
 * the right type, removed with the task, carried over by a follow-up, and
 * shown only to the stages whose work needs them.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-attach-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_STUDY = '0';
process.env.AITEAM_SCOUT = '0';
process.env.AITEAM_PHONE_NOTIFY = '0';
process.env.AITEAM_DESKTOP_NOTIFICATIONS = '0';
const promptLog = join(dir, 'prompts.log');
process.env.AITEAM_TEST_PROMPT_LOG = promptLog;

const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { registerOriginGuard } = await import('../src/http/origin-guard.js');
const { getTask, insertTask, updateTask, deleteTasksByWorkspace } = await import('../src/db/tasks.js');
const attachments = await import('../src/attachments/index.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { startScheduler, stopSchedulerForTests } = await import('../src/scheduler/index.js');
const { ATTACHMENT_BODY_LIMIT, detectImageType } = await import('@aiteam/shared');
type MissionPreset = import('../src/presets/feature-dev.js').MissionPreset;

// The production server's global limit (index.ts) — the picture routes must lift it for themselves.
const app = Fastify({ bodyLimit: 256 * 1024 });
registerOriginGuard(app);
registerHttpRoutes(app);
await app.ready();

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1'), Buffer.alloc(16)]);
const b64 = (b: Buffer) => b.toString('base64');

function workspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-attach-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd });
  return cwd;
}

function create(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/tasks', payload });
}

const attachDir = (taskId: string) => join(dirname(process.env.DB_PATH!), 'attachments', taskId);

test('사진 형식은 파일 앞부분으로 가린다 — 이름이나 브라우저가 말한 형식이 아니라', () => {
  assert.equal(detectImageType(PNG), 'image/png');
  assert.equal(detectImageType(JPEG), 'image/jpeg');
  assert.equal(detectImageType(GIF), 'image/gif');
  assert.equal(detectImageType(WEBP), 'image/webp');
  assert.equal(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(detectImageType(Buffer.from('%PDF-1.7')), null);
  assert.equal(detectImageType(Buffer.alloc(0)), null);
});

test('새 작업에 사진을 붙이면 DB 옆 폴더에 저장되고, 목록과 주소로 다시 볼 수 있다', async () => {
  const ws = workspace();
  const res = await create({
    prompt: '이 화면에서 버튼이 겹쳐요',
    workspacePath: ws,
    images: [
      { data: `data:image/png;base64,${b64(PNG)}`, mediaType: 'image/png', name: '버그.png' },
      // Claimed as png, really a jpeg: the bytes win.
      { data: b64(JPEG), mediaType: 'image/png', name: 'design.png' },
    ],
  });
  assert.equal(res.statusCode, 201, res.body);
  const task = res.json();
  assert.equal(task.attachments.length, 2);
  assert.deepEqual(
    task.attachments.map((a: { index: number; mediaType: string; name: string; inheritedFrom: string | null }) => [a.index, a.mediaType, a.name, a.inheritedFrom]),
    [
      [0, 'image/png', '버그.png', null],
      [1, 'image/jpeg', 'design.png', null],
    ],
  );

  // Next to the database, never in the owner's folder.
  assert.deepEqual(readdirSync(attachDir(task.id)).sort(), ['0.png', '1.jpg']);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }).trim(), '', '저장소에는 아무것도 생기지 않는다');

  const list = await app.inject({ method: 'GET', url: '/api/tasks' });
  const row = list.json().tasks.find((t: { id: string }) => t.id === task.id);
  assert.equal(row.attachments.length, 2);
  const plain = list.json().tasks.find((t: { id: string; attachments?: unknown }) => t.id !== task.id && !t.attachments);
  assert.ok(plain === undefined || plain.attachments === undefined, '사진 없는 작업엔 필드가 없다');

  const png = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}/attachments/0` });
  assert.equal(png.statusCode, 200);
  assert.equal(png.headers['content-type'], 'image/png');
  assert.deepEqual(png.rawPayload, PNG);
  const jpg = await app.inject({ method: 'GET', url: `/api/tasks/${task.id}/attachments/1` });
  assert.equal(jpg.headers['content-type'], 'image/jpeg');

  for (const url of [`/api/tasks/${task.id}/attachments/2`, `/api/tasks/${task.id}/attachments/-1`, `/api/tasks/${task.id}/attachments/..%2f..%2fdb.sqlite`, `/api/tasks/no-such/attachments/0`]) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
  }
});

test('사진 주소도 다른 사이트에서 온 요청은 막는다', async () => {
  const task = (await create({ prompt: '가드 확인', workspacePath: workspace(), images: [{ data: b64(PNG) }] })).json();
  const res = await app.inject({
    method: 'GET',
    url: `/api/tasks/${task.id}/attachments/0`,
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(res.statusCode, 403);
});

test('사진이 아닌 파일·너무 큰 사진·6장 이상은 쉬운 말로 거절하고 작업도 만들지 않는다', async () => {
  const ws = workspace();
  const cases: Array<[unknown[], RegExp]> = [
    [[{ data: Buffer.from('<svg onload="alert(1)"/>').toString('base64'), mediaType: 'image/png' }], /사진 파일이 아니에요/],
    [[{ data: b64(PNG) }, { data: Buffer.from('%PDF-1.7 hello').toString('base64') }], /2번째 사진은 사진 파일이 아니에요/],
    [[{ data: b64(Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)])) }], /5MB/],
    [[{ data: '!!!not base64!!!' }], /읽지 못했어요/],
    [Array.from({ length: 6 }, () => ({ data: b64(PNG) })), /5장까지/],
  ];
  for (const [images, message] of cases) {
    const res = await create({ prompt: '거절 확인', workspacePath: ws, images });
    assert.equal(res.statusCode, 400, String(message));
    assert.match(res.json().error, message);
  }
  const tasks = (await app.inject({ method: 'GET', url: '/api/tasks' })).json().tasks as Array<{ workspacePath: string }>;
  assert.equal(tasks.filter((t) => t.workspacePath === ws).length, 0, '거절된 요청은 작업을 남기지 않는다');
});

test('사진 받는 길만 본문 한도를 올린다 — 다른 길은 그대로 작다', async () => {
  const ws = workspace();
  const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
  const ok = await create({ prompt: '큰 사진', workspacePath: ws, images: [{ data: b64(big) }] });
  assert.equal(ok.statusCode, 201, '1MB 사진은 들어간다');
  assert.ok(ATTACHMENT_BODY_LIMIT > 5 * 5 * 1024 * 1024, '다섯 장을 base64로 실을 만큼');

  const patch = await app.inject({
    method: 'PATCH',
    url: `/api/tasks/${ok.json().id}`,
    payload: { prompt: 'x'.repeat(300 * 1024) },
  });
  assert.equal(patch.statusCode, 413, '다른 길은 예전처럼 256KB');
});

test('한 줄에 하나씩·예약에는 사진을 붙일 수 없다고 이유를 말한다', async () => {
  const ws = workspace();
  const batch = await app.inject({
    method: 'POST',
    url: '/api/tasks/batch',
    payload: { prompts: ['하나', '둘'], workspacePath: ws, images: [{ data: b64(PNG) }] },
  });
  assert.equal(batch.statusCode, 400);
  assert.match(batch.json().error, /한 번에 하나씩/);

  const schedule = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    payload: {
      prompt: '밤마다 확인',
      workspacePath: ws,
      repeat: 'daily',
      timeOfDay: '03:00',
      images: [{ data: b64(Buffer.concat([PNG, Buffer.alloc(400 * 1024)])) }],
    },
  });
  assert.equal(schedule.statusCode, 400, '큰 사진이어도 "너무 크다"가 아니라 이유를 말한다');
  assert.match(schedule.json().error, /예약 작업에는 아직 사진을 붙일 수 없어요/);
});

test('작업을 지우면 사진 기록과 파일도 함께 지워진다 — 폴더째 지울 때도', async () => {
  const ws = workspace();
  const one = (await create({ prompt: '지울 일', workspacePath: ws, images: [{ data: b64(GIF) }] })).json();
  assert.ok(existsSync(attachDir(one.id)));
  const del = await app.inject({ method: 'DELETE', url: `/api/tasks/${one.id}` });
  assert.equal(del.statusCode, 204);
  assert.equal(existsSync(attachDir(one.id)), false);
  assert.deepEqual(attachments.listTaskAttachments(one.id), []);
  assert.equal((await app.inject({ method: 'GET', url: `/api/tasks/${one.id}/attachments/0` })).statusCode, 404);

  const ws2 = workspace();
  const two = (await create({ prompt: '폴더째', workspacePath: ws2, images: [{ data: b64(WEBP) }] })).json();
  deleteTasksByWorkspace(ws2);
  assert.equal(existsSync(attachDir(two.id)), false);
  assert.deepEqual(attachments.listTaskAttachments(two.id), []);
});

test('이어서 작업은 앞 작업의 사진을 물려받고(표시), 새 사진이 앞에 온다 — 끄면 안 물려받는다', async () => {
  const ws = workspace();
  const parent = (await create({
    prompt: '디자인대로 만들어 주세요',
    workspacePath: ws,
    images: [{ data: b64(PNG), name: '디자인.png' }, { data: b64(JPEG), name: '참고.jpg' }],
  })).json();
  updateTask(parent.id, { status: 'completed' });

  const child = await app.inject({
    method: 'POST',
    url: `/api/tasks/${parent.id}/follow-up`,
    payload: { prompt: '여기 버튼도 고쳐 주세요', images: [{ data: b64(GIF), name: '버튼.gif' }] },
  });
  assert.equal(child.statusCode, 201, child.body);
  const got = child.json().attachments as Array<{ name: string; mediaType: string; inheritedFrom: string | null }>;
  assert.deepEqual(
    got.map((a) => [a.name, a.mediaType, a.inheritedFrom]),
    [
      ['버튼.gif', 'image/gif', null],
      ['디자인.png', 'image/png', parent.id],
      ['참고.jpg', 'image/jpeg', parent.id],
    ],
  );
  // Copies, so the earlier task can be deleted without breaking this one.
  await app.inject({ method: 'DELETE', url: `/api/tasks/${parent.id}` });
  const served = await app.inject({ method: 'GET', url: `/api/tasks/${child.json().id}/attachments/1` });
  assert.equal(served.statusCode, 200);
  assert.deepEqual(served.rawPayload, PNG);

  // Without the carry-over.
  const ws2 = workspace();
  const p2 = (await create({ prompt: '앞 작업', workspacePath: ws2, images: [{ data: b64(PNG) }] })).json();
  updateTask(p2.id, { status: 'completed' });
  const c2 = await app.inject({
    method: 'POST',
    url: `/api/tasks/${p2.id}/follow-up`,
    payload: { prompt: '사진 없이 이어서', inheritImages: false },
  });
  assert.equal(c2.statusCode, 201);
  assert.equal(c2.json().attachments, undefined);
});

test('이어서 작업도 합쳐 5장까지 — 넘치는 물려받을 사진은 뺀다', async () => {
  const ws = workspace();
  const parent = (await create({
    prompt: '앞 작업',
    workspacePath: ws,
    images: Array.from({ length: 4 }, (_, i) => ({ data: b64(PNG), name: `앞${i}.png` })),
  })).json();
  updateTask(parent.id, { status: 'completed' });
  const child = await app.inject({
    method: 'POST',
    url: `/api/tasks/${parent.id}/follow-up`,
    payload: { prompt: '이어서', images: [{ data: b64(JPEG), name: '새1.jpg' }, { data: b64(JPEG), name: '새2.jpg' }] },
  });
  assert.equal(child.statusCode, 201);
  assert.deepEqual(
    (child.json().attachments as Array<{ name: string }>).map((a) => a.name),
    ['새1.jpg', '새2.jpg', '앞0.png', '앞1.png', '앞2.png'],
  );
});

test('서버 사진 폴더가 작업 저장소 안에 있고 git이 무시하지 않으면 붙이지 않는다', () => {
  // The DB's own folder as the "repository": attachments/ would be committed.
  execFileSync('git', ['init', '-q', '.'], { cwd: dir });
  try {
    assert.equal(attachments.attachmentsLandInRepo(dir), true);
    writeFileSync(join(dir, '.gitignore'), 'attachments/\n');
    assert.equal(attachments.attachmentsLandInRepo(dir), false, 'git이 무시하는 자리면 괜찮다');
  } finally {
    execFileSync('rm', ['-rf', join(dir, '.git'), join(dir, '.gitignore')]);
  }
  assert.equal(attachments.attachmentsLandInRepo(workspace()), false, '저장소 밖이면 괜찮다');
});

test('어느 단계가 사진을 보는지: 이해·구현·검토는 보고, 보안·테스트 고치기·방향 점검은 안내만', () => {
  for (const t of ['plan', 'design', 'diff', 'ui-diff', 'rework', 'test-result', 'review'] as const) {
    assert.equal(attachments.stageSeesImages(t), true, t);
  }
  for (const t of ['security-review', 'test-fix', 'direction'] as const) {
    assert.equal(attachments.stageSeesImages(t), false, t);
  }
  const images = [
    { path: '/x/0.png', mediaType: 'image/png' as const, name: '버그.png', inherited: false },
    { path: '/x/1.png', mediaType: 'image/png' as const, name: null, inherited: true },
  ];
  const shown = attachments.renderImageNote(images, true);
  assert.match(shown, /사진 2장을 함께 보냈어요/);
  assert.match(shown, /그중 1장은 이어서 하는 이전 작업/);
  assert.match(shown, /1\. 버그\.png\n2\. 이름 없는 사진 \(이전 작업\)/);
  assert.match(attachments.renderImageNote(images, false), /이 단계에는 넣지 않았어요/);
  assert.equal(attachments.renderImageNote([], true), '');
});

const promptsOf = (stage: string) =>
  readFileSync(promptLog, 'utf8')
    .split('=== ')
    .filter((s) => s.startsWith(`${stage}\n`));
const imageTraceOf = (stage: string) =>
  readFileSync(promptLog, 'utf8')
    .split('=== ')
    .filter((s) => s.startsWith(`${stage} (images)\n`));

test('가짜 엔진: 사진을 보는 단계만 파일을 받고, 모든 단계가 "첨부 사진" 안내를 받는다', async () => {
  const ws = workspace();
  const task = insertTask({ id: randomUUID(), prompt: '사진 보고 고쳐 주세요', preset: 'auto', workspacePath: ws });
  attachments.saveTaskAttachments(task.id, {
    images: [
      { bytes: PNG, mediaType: 'image/png', name: '화면.png' },
      { bytes: GIF, mediaType: 'image/gif', name: '움직임.gif' },
    ],
  });
  const preset: MissionPreset = {
    name: 'attach-check',
    stages: [
      { stage: 'pm', consumes: [], produces: 'plan', permissionMode: 'plan', maxTurns: 5 },
      { stage: 'backend', consumes: ['plan'], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 5 },
      { stage: 'security', consumes: ['diff'], produces: 'security-review', permissionMode: 'plan', maxTurns: 5 },
      { stage: 'techlead', consumes: ['diff', 'security-review'], produces: 'review', permissionMode: 'plan', maxTurns: 5 },
    ],
  };
  writeFileSync(promptLog, '');
  process.env.AITEAM_TEST_BIG_DIFF = '1';
  try {
    const run = createRun({ task: task.prompt, preset, tokenBudget: 200_000 });
    const result = await runPipeline({
      runId: run.id,
      task: task.prompt,
      preset,
      workspacePath: ws,
      images: attachments.stageImagesOf(task.id),
    });
    assert.equal(result.status, 'completed', result.reason);
  } finally {
    delete process.env.AITEAM_TEST_BIG_DIFF;
  }

  for (const stage of ['pm', 'backend', 'techlead']) {
    const [prompt] = promptsOf(stage);
    assert.ok(prompt?.includes('## 첨부 사진') && prompt.includes('사진 2장을 함께 보냈어요'), stage);
    const [trace] = imageTraceOf(stage);
    assert.match(trace ?? '', /\[images\] 2장 받음 \(image\/png:\d+, image\/gif:\d+\)/, stage);
  }
  const [security] = promptsOf('security');
  assert.ok(security, '보안 단계가 돌았다');
  assert.match(security, /이 단계에는 넣지 않았어요/);
  assert.equal(imageTraceOf('security').length, 0, '보안 점검은 사진을 받지 않는다');
  assert.equal(
    execFileSync('git', ['ls-files'], { cwd: ws, encoding: 'utf8' }).split('\n').some((f) => /attachments|\.(png|gif)$/.test(f)),
    false,
    '저장소에 사진이 커밋되지 않는다',
  );
});

test('사진 없는 작업은 안내도 흔적도 없다 (예전 그대로)', async () => {
  const ws = workspace();
  const preset: MissionPreset = {
    name: 'no-attach',
    stages: [{ stage: 'backend', consumes: [], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 5 }],
  };
  writeFileSync(promptLog, '');
  const run = createRun({ task: '그냥 일', preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: '그냥 일', preset, workspacePath: ws, images: [] });
  assert.equal(result.status, 'completed');
  assert.ok(!promptsOf('backend')[0]?.includes('첨부 사진'));
  assert.equal(imageTraceOf('backend').length, 0);
});

test('스케줄러가 작업의 사진을 단계에 넘긴다 (화면에서 맡긴 그대로 끝까지)', async () => {
  const ws = workspace();
  const res = await create({
    prompt: '이 디자인처럼 바꿔 주세요',
    workspacePath: ws,
    preset: 'feature-dev',
    images: [{ data: b64(PNG), name: '목표.png' }],
  });
  assert.equal(res.statusCode, 201);
  const id = res.json().id as string;
  writeFileSync(promptLog, '');
  startScheduler();
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !['completed', 'needs-review', 'failed'].includes(getTask(id)!.status)) await sleep(100);
  } finally {
    stopSchedulerForTests();
  }
  assert.ok(['completed', 'needs-review'].includes(getTask(id)!.status), getTask(id)!.status);
  assert.match(imageTraceOf('pm')[0] ?? '', /\[images\] 1장 받음 \(image\/png:/);
  assert.match(imageTraceOf('backend')[0] ?? '', /\[images\] 1장 받음/);
});
