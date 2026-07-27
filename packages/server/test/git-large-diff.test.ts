import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A stage's diff is taken AFTER its work is committed, so anything that throws
 * here fails a run whose work already succeeded. Node's execFileSync defaults
 * to a 1 MiB maxBuffer and raises ENOBUFS past it, which a scaffolded project
 * or a committed lockfile clears easily.
 */

const AUTHOR = ['-c', 'user.email=test@aiteam.local', '-c', 'user.name=aiteam test'];

function makeRepoWithBigDiff(approxMb: number): { cwd: string; base: string; head: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-bigdiff-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
  run(['init', '-q', '.']);
  run([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'init']);
  const base = run(['rev-parse', 'HEAD']);

  // ~50 chars per line, so 20k lines per MB.
  const lines = approxMb * 20_000;
  writeFileSync(
    join(cwd, 'generated.txt'),
    Array.from({ length: lines }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'),
  );
  run(['add', '-A']);
  run([...AUTHOR, 'commit', '-q', '-m', 'big generated commit']);
  return { cwd, base, head: run(['rev-parse', 'HEAD']) };
}

test('1MiB를 넘는 diff에서도 터지지 않는다 (ENOBUFS 회귀)', async () => {
  const { cwd, base, head } = makeRepoWithBigDiff(3);

  // Baseline: the old default really does fail on this input, so the guard below
  // is testing something real and not a no-op.
  assert.throws(
    () => execFileSync('git', ['diff', `${base}..${head}`], { cwd, encoding: 'utf-8' }),
    /ENOBUFS/,
    '기본 maxBuffer로는 실제로 터져야 한다 (이 테스트가 의미 있으려면)',
  );

  const { gitDiff } = await import('../src/orchestrator/workspace-git.js');
  const result = gitDiff(cwd, base, head);

  assert.deepEqual(result.filesChanged, ['generated.txt'], '파일 목록은 잘리지 않는다');
  assert.ok(result.patch.length > 0, 'patch 내용이 있어야 한다');
});

test('거대한 patch는 저장 한도까지만 잘리고, 잘렸다고 알려준다', async () => {
  const { cwd, base, head } = makeRepoWithBigDiff(3);
  const { gitDiff, MAX_PATCH_CHARS } = await import('../src/orchestrator/workspace-git.js');

  const { patch } = gitDiff(cwd, base, head);

  assert.ok(
    patch.length < MAX_PATCH_CHARS + 500,
    `patch가 한도(${MAX_PATCH_CHARS}) 근처로 제한되어야 한다 — 실제 ${patch.length}`,
  );
  assert.match(patch, /여기까지만 저장했어요/, '잘렸다는 사실이 본문에 남아야 한다');
  assert.match(patch, new RegExp(head.slice(0, 7)), '전체를 찾아갈 커밋 sha가 적혀 있어야 한다');
});

test('자동 승인 판정이 잘린 patch 때문에 뒤집히지 않는다', async () => {
  // The review/QA auto-approve path counts changed lines in the stored patch
  // and skips the session at <= 25. A cap tight enough to drop a huge change
  // under that threshold would silently skip review on a big change.
  const { cwd, base, head } = makeRepoWithBigDiff(3);
  const { gitDiff } = await import('../src/orchestrator/workspace-git.js');

  const { patch } = gitDiff(cwd, base, head);
  const changedLines = patch.split('\n').filter((l) => /^\+(?!\+\+)|^-(?!--)/.test(l)).length;

  assert.ok(
    changedLines > 25,
    `잘린 뒤에도 25줄을 훨씬 넘어야 한다 (실제 ${changedLines}줄) — 안 그러면 큰 변경이 리뷰를 건너뛴다`,
  );
});
