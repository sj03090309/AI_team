import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIsolatedCodexLauncher } from '../src/engine/codex-runtime.js';

test('같은 CLI에 공식 격리 플래그만 추가하고 경로의 공백과 따옴표를 안전하게 전달한다', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aiteam-fake-cli-'));
  const fakeCli = join(directory, "fake ' CLI.mjs");
  writeFileSync(fakeCli, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n');
  const launcher = createIsolatedCodexLauncher(fakeCli);
  try {
    assert.equal(statSync(launcher.path).mode & 0o777, 0o700);
    const argumentsSeen = JSON.parse(execFileSync(launcher.path, ['exec', '--config', 'project_doc_max_bytes=0', '--cd', directory], { encoding: 'utf8' }));
    assert.deepEqual(argumentsSeen, ['exec', '--config', 'project_doc_max_bytes=0', '--cd', directory, '--ignore-user-config', '--ignore-rules', '--ephemeral']);
  } finally {
    launcher.cleanup();
    launcher.cleanup();
    rmSync(directory, { recursive: true, force: true });
  }
  assert.equal(existsSync(launcher.path), false);
});
