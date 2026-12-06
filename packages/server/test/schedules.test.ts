import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-schedules-')), 'test.sqlite');
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_SCHEDULES = '0';
const Fastify = (await import('fastify')).default;
const { registerHttpRoutes } = await import('../src/http/routes.js');
const { listTasksByWorkspace } = await import('../src/db/tasks.js');
const { getSchedule, updateSchedule } = await import('../src/db/schedules.js');
const { runDueSchedules, startScheduleTicker, stopScheduleTicker } = await import('../src/schedules/index.js');
const app = Fastify();
registerHttpRoutes(app);
await app.ready();

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), 'aiteam-schedules-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: path });
  return path;
}

async function create(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/api/schedules', payload });
}

test('예약을 만들면 다음 실행 시각이 정해지고 목록에 보인다', async () => {
  const path = workspace();
  const res = await create({ prompt: '깨진 테스트 고치기', workspacePath: path, repeat: 'daily', timeOfDay: '02:00', planFirst: true });
  assert.equal(res.statusCode, 201);
  const s = res.json();
  assert.equal(s.enabled, true);
  assert.equal(s.planFirst, true);
  assert.equal(s.weekday, null);
  assert.ok(new Date(s.nextRunAt).getTime() > Date.now());
  const d = new Date(s.nextRunAt);
  assert.equal(`${d.getHours()}:${d.getMinutes()}`, '2:0');

  const list = (await app.inject({ method: 'GET', url: '/api/schedules' })).json().schedules;
  assert.ok(list.some((x: { id: string }) => x.id === s.id));
});

test('잘못된 입력은 한국어로 거절한다', async () => {
  const path = workspace();
  const badTime = await create({ prompt: 'x', workspacePath: path, repeat: 'daily', timeOfDay: '25:00' });
  assert.equal(badTime.statusCode, 400);
  assert.match(badTime.json().error, /시각/);

  const noDay = await create({ prompt: 'x', workspacePath: path, repeat: 'weekly', timeOfDay: '09:00' });
  assert.equal(noDay.statusCode, 400);
  assert.match(noDay.json().error, /요일/);

  const noFolder = await create({ prompt: 'x', workspacePath: '/definitely/not/here', repeat: 'once', timeOfDay: '09:00' });
  assert.equal(noFolder.statusCode, 400);
  assert.match(noFolder.json().error, /폴더/);

  const noPrompt = await create({ prompt: '   ', workspacePath: path, repeat: 'once', timeOfDay: '09:00' });
  assert.equal(noPrompt.statusCode, 400);
  assert.match(noPrompt.json().error, /무엇을/);
});

test('끄면 다음 시각이 사라지고, 다시 켜면 지금부터 새로 센다', async () => {
  const path = workspace();
  const s = (await create({ prompt: '주간 점검', workspacePath: path, repeat: 'weekly', timeOfDay: '09:00', weekday: 1 })).json();
  assert.equal(new Date(s.nextRunAt).getDay(), 1);

  const off = await app.inject({ method: 'PATCH', url: `/api/schedules/${s.id}`, payload: { enabled: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(off.json().enabled, false);
  assert.equal(off.json().nextRunAt, null);

  const on = await app.inject({ method: 'PATCH', url: `/api/schedules/${s.id}`, payload: { enabled: true } });
  assert.equal(on.json().enabled, true);
  assert.equal(on.json().nextRunAt, s.nextRunAt);

  const moved = await app.inject({ method: 'PATCH', url: `/api/schedules/${s.id}`, payload: { weekday: 5, timeOfDay: '18:30' } });
  const d = new Date(moved.json().nextRunAt);
  assert.equal(d.getDay(), 5);
  assert.equal(d.getHours(), 18);

  const daily = await app.inject({ method: 'PATCH', url: `/api/schedules/${s.id}`, payload: { repeat: 'daily' } });
  assert.equal(daily.json().weekday, null, '매일로 바꾸면 요일은 지운다');

  const missing = await app.inject({ method: 'PATCH', url: '/api/schedules/nope', payload: { enabled: true } });
  assert.equal(missing.statusCode, 404);
});

test('지금 한 번 실행: 작업이 생기고 정해진 시각은 그대로', async () => {
  const path = workspace();
  const s = (await create({ prompt: '지금 돌려볼 일', workspacePath: path, repeat: 'daily', timeOfDay: '03:00', engine: 'claude', isolated: true })).json();
  const res = await app.inject({ method: 'POST', url: `/api/schedules/${s.id}/run-now` });
  assert.equal(res.statusCode, 201);
  const { task, schedule } = res.json();
  assert.equal(task.prompt, '지금 돌려볼 일');
  assert.equal(task.engine, 'claude');
  assert.equal(task.isolated, true);
  assert.equal(task.status, 'pending');
  assert.equal(schedule.lastTaskId, task.id);
  assert.equal(schedule.nextRunAt, s.nextRunAt);
  assert.equal(listTasksByWorkspace(path).length, 1);
});

test('삭제하면 사라진다', async () => {
  const s = (await create({ prompt: '지울 예약', workspacePath: workspace(), repeat: 'once', timeOfDay: '07:00' })).json();
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/schedules/${s.id}` })).statusCode, 200);
  assert.equal(getSchedule(s.id), undefined);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/schedules/${s.id}` })).statusCode, 404);
});

test('시각이 지난 예약은 한 번만 돌고 다음 시각으로 넘어간다 (며칠 놓쳐도 한 번)', async () => {
  const path = workspace();
  const s = (await create({ prompt: '매일 하는 일', workspacePath: path, repeat: 'daily', timeOfDay: '02:00' })).json();
  // As if the server was off for three days.
  updateSchedule(s.id, { nextRunAt: new Date(Date.now() - 3 * 24 * 3_600_000).toISOString() });
  const now = new Date();
  const fired = runDueSchedules(now).filter((f) => f.scheduleId === s.id);
  assert.equal(fired.length, 1);
  assert.ok(fired[0].taskId);
  assert.equal(listTasksByWorkspace(path).length, 1);
  const after = getSchedule(s.id)!;
  assert.ok(new Date(after.nextRunAt!).getTime() > now.getTime());
  assert.equal(after.lastTaskId, fired[0].taskId);
  assert.equal(after.lastError, null);

  // A second look straight after finds nothing due.
  assert.equal(runDueSchedules(now).filter((f) => f.scheduleId === s.id).length, 0);
  assert.equal(listTasksByWorkspace(path).length, 1);
});

test("'한 번' 예약은 돌고 나면 꺼진다", async () => {
  const path = workspace();
  const s = (await create({ prompt: '오늘 밤 한 번', workspacePath: path, repeat: 'once', timeOfDay: '23:00' })).json();
  updateSchedule(s.id, { nextRunAt: new Date(Date.now() - 60_000).toISOString() });
  runDueSchedules();
  const after = getSchedule(s.id)!;
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, null);
  assert.equal(listTasksByWorkspace(path).length, 1);
});

test('폴더가 사라졌으면 건너뛰고 이유를 남기고 다음 시각으로 넘어간다', async () => {
  const path = workspace();
  const s = (await create({ prompt: '사라질 폴더', workspacePath: path, repeat: 'daily', timeOfDay: '04:00' })).json();
  rmSync(path, { recursive: true, force: true });
  updateSchedule(s.id, { nextRunAt: new Date(Date.now() - 60_000).toISOString() });
  const fired = runDueSchedules().filter((f) => f.scheduleId === s.id);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].taskId, null);
  assert.match(fired[0].skipped ?? '', /폴더/);
  const after = getSchedule(s.id)!;
  assert.match(after.lastError ?? '', /폴더/);
  assert.equal(after.enabled, true);
  assert.ok(new Date(after.nextRunAt!).getTime() > Date.now());
  assert.equal(listTasksByWorkspace(path).length, 0);

  const runNow = await app.inject({ method: 'POST', url: `/api/schedules/${s.id}/run-now` });
  assert.equal(runNow.statusCode, 400);
});

test('꺼진 예약은 시각이 와도 돌지 않는다', async () => {
  const path = workspace();
  const s = (await create({ prompt: '꺼둔 일', workspacePath: path, repeat: 'daily', timeOfDay: '05:00' })).json();
  updateSchedule(s.id, { enabled: false, nextRunAt: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(runDueSchedules().filter((f) => f.scheduleId === s.id).length, 0);
  assert.equal(listTasksByWorkspace(path).length, 0);
});

test('AITEAM_SCHEDULES=0 이면 시계가 켜지지 않는다', () => {
  const path = workspace();
  return create({ prompt: '시계 꺼짐', workspacePath: path, repeat: 'daily', timeOfDay: '06:00' }).then((res) => {
    updateSchedule(res.json().id, { nextRunAt: new Date(Date.now() - 60_000).toISOString() });
    startScheduleTicker();
    stopScheduleTicker();
    assert.equal(listTasksByWorkspace(path).length, 0);
  });
});
