import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCheckpoint } from '../src/orchestrator/workspace-git.js';

const AUTHOR = ['-c', 'user.email=test@aiteam.local', '-c', 'user.name=aiteam test'];

function initRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-secretgit-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
  run(['init', '-q', '.']);
  run([...AUTHOR, 'commit', '-q', '--allow-empty', '-m', 'init']);
  return cwd;
}

function gitLs(cwd: string): string[] {
  return execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd, encoding: 'utf-8' })
    .trim()
    .split('\n')
    .filter(Boolean);
}

test('워크스페이스에 이미 있던 .env는 커밋되지 않고 디스크에 남는다', () => {
  const cwd = initRepo();
  writeFileSync(join(cwd, 'src.ts'), 'export const x = 1;\n');
  writeFileSync(join(cwd, '.env'), 'API_KEY=super-secret-value\n');

  const { committed } = gitCheckpoint(cwd, 'stage checkpoint');

  assert.equal(committed, true, '.env를 뺀 나머지 변경은 여전히 커밋돼야 한다');
  const tracked = gitLs(cwd);
  assert.ok(tracked.includes('src.ts'), '평범한 파일은 정상적으로 커밋된다');
  assert.ok(!tracked.includes('.env'), '.env는 git 이력에 들어가면 안 된다');

  // Stays on disk, untouched — the agent's other work isn't punished for a
  // secret file existing nearby, and nothing was silently deleted.
  const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8' });
  assert.match(status, /\?\? \.env/, '.env는 추적되지 않은 채 그대로 남아 있어야 한다');
});

test('스테이징된 게 전부 비밀 파일이면 커밋 자체를 만들지 않는다', () => {
  const cwd = initRepo();
  writeFileSync(join(cwd, '.env'), 'TOKEN=abc\n');

  const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();
  const { committed } = gitCheckpoint(cwd, 'stage checkpoint');
  const after = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' }).trim();

  assert.equal(committed, false, '커밋할 게 없다고 정직하게 보고해야 한다');
  assert.equal(before, after, 'HEAD가 움직이면 안 된다 (빈 커밋도 안 됨)');
});

test('.env.example처럼 실제 값이 아닌 문서 파일은 정상적으로 커밋된다', () => {
  const cwd = initRepo();
  writeFileSync(join(cwd, '.env.example'), 'API_KEY=\n');

  const { committed } = gitCheckpoint(cwd, 'stage checkpoint');

  assert.equal(committed, true);
  assert.ok(gitLs(cwd).includes('.env.example'));
});

test('여러 종류의 자격증명 파일을 한 번에 걸러낸다', () => {
  const cwd = initRepo();
  writeFileSync(join(cwd, 'README.md'), '# hi\n');
  writeFileSync(join(cwd, '.env'), 'X=1\n');
  writeFileSync(join(cwd, 'id_rsa'), 'not a real key\n');

  gitCheckpoint(cwd, 'stage checkpoint');

  const tracked = gitLs(cwd);
  assert.ok(tracked.includes('README.md'));
  assert.ok(!tracked.includes('.env'));
  assert.ok(!tracked.includes('id_rsa'));
});
