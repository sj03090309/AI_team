import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M50: the two things that quietly ruin a night — the Mac falling asleep while
 * work is waiting, and one stuck stage holding its folder forever.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-overnight-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
process.env.AITEAM_TEST_TIMEOUT_STAGE = 'backend';

const { setKeepAwake, isKeepingAwake, setSpawnerForTests } = await import('../src/power/keep-awake.js');
const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { resolvePreset } = await import('../src/presets/index.js');
const { getRun } = await import('../src/db/runs.js');
const { stageTimeoutMs } = await import('../src/engine/claude-agent.js');

function fakeChild(log: string[]): ChildProcess {
  const ee = new EventEmitter() as unknown as ChildProcess;
  (ee as unknown as { kill: () => boolean }).kill = () => {
    log.push('kill');
    return true;
  };
  return ee;
}

test('할 일이 있으면 잠자기 방지를 한 번만 걸고, 없어지면 푼다', { skip: process.platform !== 'darwin' }, () => {
  const log: string[] = [];
  // The suite runs with AITEAM_KEEP_AWAKE=0 so no real caffeinate starts;
  // this test swaps the launcher out, so it can turn the feature back on.
  const saved = process.env.AITEAM_KEEP_AWAKE;
  delete process.env.AITEAM_KEEP_AWAKE;
  setSpawnerForTests((cmd, args) => {
    log.push(`${cmd} ${args.slice(0, 3).join(' ')}`);
    return fakeChild(log);
  });
  try {
    setKeepAwake(true);
    setKeepAwake(true);
    setKeepAwake(true);
    assert.equal(isKeepingAwake(), true);
    assert.deepEqual(log, ['caffeinate -i -s -w'], '매 tick마다 새로 띄우면 안 된다');

    setKeepAwake(false);
    assert.equal(isKeepingAwake(), false);
    assert.deepEqual(log, ['caffeinate -i -s -w', 'kill']);
  } finally {
    setSpawnerForTests(null);
    if (saved !== undefined) process.env.AITEAM_KEEP_AWAKE = saved;
  }
});

test('AITEAM_KEEP_AWAKE=0이면 아무것도 띄우지 않는다', () => {
  const log: string[] = [];
  setSpawnerForTests(() => {
    log.push('spawned');
    return fakeChild(log);
  });
  const saved = process.env.AITEAM_KEEP_AWAKE;
  process.env.AITEAM_KEEP_AWAKE = '0';
  try {
    setKeepAwake(true);
    assert.deepEqual(log, []);
    assert.equal(isKeepingAwake(), false);
  } finally {
    if (saved === undefined) delete process.env.AITEAM_KEEP_AWAKE;
    else process.env.AITEAM_KEEP_AWAKE = saved;
    setSpawnerForTests(null);
  }
});

test('단계 시간 제한은 기본 90분, 설정으로 바꿀 수 있다', () => {
  assert.equal(stageTimeoutMs(), 90 * 60_000);
  process.env.AITEAM_STAGE_TIMEOUT_MIN = '30';
  assert.equal(stageTimeoutMs(), 30 * 60_000);
  process.env.AITEAM_STAGE_TIMEOUT_MIN = 'nonsense';
  assert.equal(stageTimeoutMs(), 90 * 60_000, '잘못된 값이면 기본값');
  delete process.env.AITEAM_STAGE_TIMEOUT_MIN;
});

test('시간을 넘긴 단계는 쉬었다 다시가 아니라 멈추고, 이유를 한국어로 남긴다', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-overnight-ws-'));
  execFileSync('git', ['init', '-q', '.'], { cwd });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd });

  const preset = resolvePreset('feature-dev')!;
  const run = createRun({ task: '시간 초과 확인', preset, tokenBudget: 200_000 });
  const result = await runPipeline({ runId: run.id, task: '시간 초과 확인', preset, workspacePath: cwd });

  assert.equal(result.status, 'failed', '같은 세션을 타이머로 계속 재시도하면 창만 탄다');
  const reason = getRun(run.id)!.lastPauseReason ?? '';
  assert.match(reason, /서버 담당 차례가 90분 넘게 끝나지 않아 멈췄어요/);
  assert.match(reason, /다시 시도하면/);
});

test('디스크 여유가 기준보다 적으면 새 작업을 막는다고 판단한다', async () => {
  const { diskState, minFreeMb } = await import('../src/power/disk.js');
  // The suite runs with AITEAM_MIN_FREE_MB=0 so scheduling tests don't
  // depend on this machine's free space; check the real default here.
  const saved = process.env.AITEAM_MIN_FREE_MB;
  delete process.env.AITEAM_MIN_FREE_MB;
  assert.equal(minFreeMb(), 512);
  assert.deepEqual(diskState(300), { freeMb: 300, low: true });
  assert.deepEqual(diskState(4096), { freeMb: 4096, low: false });
  assert.deepEqual(diskState(null), { freeMb: null, low: false }, '모르면 막지 않는다');
  process.env.AITEAM_MIN_FREE_MB = '0';
  assert.equal(diskState(10).low, false, '0이면 끈다');
  if (saved === undefined) delete process.env.AITEAM_MIN_FREE_MB;
  else process.env.AITEAM_MIN_FREE_MB = saved;
});
