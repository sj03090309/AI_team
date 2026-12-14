import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useTestDb } from './helpers.js';

useTestDb('aiteam-search-path-', { fakeEngine: true });
const { safeSearchPath } = await import('../src/config.js');

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('PATH에서 상대 경로와 이 프로그램 폴더를 뺀다', () => {
  const path = ['./node_modules/.bin', '', '.', '/opt/app/node_modules/.bin', '/opt/app', '/opt/app-other/bin', '/usr/bin'];
  assert.equal(safeSearchPath(path.join(delimiter), '/opt/app'), ['/opt/app-other/bin', '/usr/bin'].join(delimiter));
  assert.equal(safeSearchPath('./bin', '/opt/app'), '/usr/bin:/bin:/usr/sbin:/sbin');
});

test('서버가 띄우는 프로그램의 PATH는 정리돼 있다', () => {
  const entries = (process.env.PATH ?? '').split(delimiter);
  assert.ok(entries.every((e) => isAbsolute(e)), process.env.PATH);
  assert.ok(entries.every((e) => e !== repoRoot && !e.startsWith(repoRoot + sep)), process.env.PATH);
});

test('작업 폴더에 심어 둔 같은 이름의 파일은 실행되지 않는다', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-planted-'));
  try {
    const planted = join(cwd, 'node_modules', '.bin', 'git');
    mkdirSync(dirname(planted), { recursive: true });
    writeFileSync(planted, '#!/bin/sh\necho planted\n');
    chmodSync(planted, 0o755);
    assert.match(execFileSync('git', ['--version'], { cwd, encoding: 'utf8' }), /^git version/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
