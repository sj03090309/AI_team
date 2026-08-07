import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * M41: 반려된 작업을 다시 시도하면 실제로 뭔가가 다시 돌아야 한다.
 *
 * 실사용에서 걸린 것: "다시 시도 눌렀는데 그대로야". 눌리긴 눌렸고, 실행도
 * 재개됐는데, 2초 만에 같은 `봐주세요`로 돌아왔다.
 *
 * 원인은 재개 경로였다. 아티팩트가 이미 있는 단계는 토큰을 아끼려고 건너뛰는데,
 * 재작업을 배정하는 코드가 "단계를 **실행한** 뒤"에만 놓여 있었다. 그래서 리뷰
 * 단계가 건너뛰어지면 재작업이 배정될 기회 자체가 없고, 파이프라인은 시작할 때와
 * 똑같은 반려로 곧장 걸어간다. 밖에서 보면 버튼이 죽은 것과 구별이 안 된다.
 */

const dir = mkdtempSync(join(tmpdir(), 'aiteam-retry-rejected-'));
process.env.DB_PATH = join(dir, 'db.sqlite');
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
process.env.AITEAM_TEST_FAKE_ENGINE = '1';
// 작은 diff는 리뷰 세션을 아예 생략하므로, 리뷰가 실제로 돌게 크게 만든다.
process.env.AITEAM_TEST_BIG_DIFF = '1';

function initWorkspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-retry-rejected-ws-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
  run(['init', '-q', '.']);
  run(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

const { createRun, runPipeline } = await import('../src/orchestrator/pipeline.js');
const { listArtifactsByRun } = await import('../src/db/artifacts.js');
const { getDb } = await import('../src/db/index.js');
const { resolvePreset } = await import('../src/presets/index.js');

const preset = resolvePreset('build-fix')!;

test('반려로 끝난 실행을 재개하면 재작업 단계가 실제로 돈다', async () => {
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '반려 후 재시도', preset, tokenBudget: 200_000 });

  // 1회차: 팀장이 반려 → 재작업 1회 → 그래도 반려 → 봐주세요로 끝난다.
  const first = await runPipeline({
    runId: run.id,
    task: '반려 후 재시도',
    preset,
    workspacePath,
    onEvent: () => {},
  });
  // runPipeline은 "단계는 다 돌았다"는 뜻의 completed + 판정을 따로 돌려준다.
  // 큐의 `봐주세요` 상태는 스케줄러가 이 verdict를 보고 붙인다.
  assert.equal(first.verdict, 'rejected', '1회차는 반려로 끝나야 이 테스트가 성립한다');

  const afterFirst = listArtifactsByRun(run.id).map((a) => a.type);
  assert.ok(afterFirst.includes('review'), '리뷰 아티팩트가 남아 있어야 재개 시 건너뛰어진다');
  assert.ok(afterFirst.includes('rework'), '1회차에서 재작업까지는 돌았다');

  // 실제로 겪은 상태를 만든다: 재작업이 **배정된 직후 크래시**해서 결과물이
  // 없는 실행. 운영 로그에 그대로 남아 있다 —
  //   [pipeline] 리뷰가 수정을 요구 — "backend"에게 재작업 1회 배정
  //   [scheduler] task b67a217b… threw unexpectedly: SqliteError: …
  // 그 크래시(M39에서 고친 외래키 버그)는 재작업 결과물이 저장되기 전에 났다.
  const db = getDb();
  db.prepare("DELETE FROM artifacts WHERE run_id = ? AND type = 'rework'").run(run.id);

  // 이제 "다시 시도". 리뷰를 포함한 모든 단계는 아티팩트가 있어 건너뛰어진다 —
  // 그래도 반려가 살아 있으니 재작업은 다시 배정돼야 한다.
  const before = listArtifactsByRun(run.id).length;
  await runPipeline({
    runId: run.id,
    task: '반려 후 재시도',
    preset,
    workspacePath,
    onEvent: () => {},
  });
  const types = listArtifactsByRun(run.id).map((a) => a.type);

  assert.ok(
    types.includes('rework'),
    `건너뛴 리뷰도 재작업을 배정할 수 있어야 한다 — 아니면 반려된 작업은 영원히 제자리다 (지금: ${types.join(', ')})`,
  );
  assert.ok(listArtifactsByRun(run.id).length > before, '무언가는 다시 돌아야 한다');

  delete process.env.AITEAM_TEST_REJECT_STAGE;
});

test('재작업은 재개를 반복해도 한 번만 (밤새 리뷰 핑퐁 방지)', async () => {
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '재작업 상한', preset, tokenBudget: 200_000 });

  for (let i = 0; i < 3; i++) {
    await runPipeline({
      runId: run.id,
      task: '재작업 상한',
      preset,
      workspacePath,
      onEvent: () => {},
    });
  }

  const reworks = listArtifactsByRun(run.id).filter((a) => a.type === 'rework').length;
  assert.equal(reworks, 1, `재작업은 실행당 1회여야 한다 (실제 ${reworks}회)`);

  delete process.env.AITEAM_TEST_REJECT_STAGE;
});

test('재작업 뒤에는 팀장이 다시 본다 (고친 걸 아무도 확인 안 하면 안 됨)', async () => {
  // 이게 마지막 남은 구멍이었다. 재작업은 리뷰 **뒤에** 도는데, 최종 판정은 그
  // 리뷰 아티팩트를 그대로 읽었다 — 즉 고치기 **전에** 쓰인 판정이다. 그래서
  // 엔지니어가 실제로 고친 작업도 계속 `봐주세요`로 끝났고, 화면에 뜨는 이유는
  // 이미 없어진 버그를 설명하고 있었다.
  process.env.AITEAM_TEST_REJECT_STAGE = 'techlead';
  const workspacePath = initWorkspace();
  const run = createRun({ task: '재작업 후 재검토', preset, tokenBudget: 200_000 });

  await runPipeline({
    runId: run.id,
    task: '재작업 후 재검토',
    preset,
    workspacePath,
    onEvent: () => {},
  });

  const arts = listArtifactsByRun(run.id);
  // 리뷰는 두 번 나온다(원래 판정 + 재검토). 마지막 것이 최종 판정이다.
  const reviews = arts.filter((a) => a.type === 'review').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const rework = arts.find((a) => a.type === 'rework');
  const review = reviews[reviews.length - 1];
  assert.ok(rework && review, '재작업과 리뷰가 모두 있어야 한다');
  assert.equal(reviews.length, 2, `재작업 뒤 재검토가 있어야 한다 (리뷰 ${reviews.length}건)`);
  assert.ok(
    review.createdAt >= rework.createdAt,
    `판정은 수정 뒤에 내려져야 한다 (리뷰 ${review.createdAt}, 재작업 ${rework.createdAt})`,
  );

  delete process.env.AITEAM_TEST_REJECT_STAGE;
});
