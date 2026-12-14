import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkDeletable, folderNameOf } from '../src/workspaces/remove.js';

/**
 * A real directory under home, which is where legitimate workspaces live. The
 * sandbox around project code (aiteam's own tests run in it when a task is about
 * aiteam) lets nothing be made there, so that one test is skipped inside it.
 */
const safeDir = process.env.AITEAM_SANDBOXED ? '' : mkdtempSync(join(homedir(), '.aiteam-deltest-'));
if (safeDir) {
  mkdirSync(join(safeDir, 'sub'), { recursive: true });
  process.on('exit', () => rmSync(safeDir, { recursive: true, force: true }));
}

const AITEAM_ROOT = resolve(join(import.meta.dirname, '..', '..', '..'));

test('홈 디렉터리와 루트는 어떤 확인으로도 삭제할 수 없다', () => {
  assert.notEqual(checkDeletable(homedir()), null);
  assert.notEqual(checkDeletable('/'), null);
});

test('홈을 포함하는 상위 폴더도 거부된다', () => {
  // /Users 는 홈의 부모 — 지우면 사용자 계정 전체가 날아간다
  assert.notEqual(checkDeletable(resolve(homedir(), '..')), null);
});

test('프로그램 자신(aiteam)은 삭제할 수 없다', () => {
  const reason = checkDeletable(AITEAM_ROOT);
  assert.notEqual(reason, null, 'aiteam 루트가 삭제 가능으로 판정됨');
  assert.match(reason!, /aiteam/);
});

test('홈 디렉터리 밖은 거부된다', () => {
  // A fixed path, not tmpdir(): the suite points TMPDIR at a per-run scratch
  // folder so it can be cleaned up, and where that lands (under home or not)
  // depends on the caller's TMPDIR.
  assert.notEqual(checkDeletable('/private/tmp'), null);
  assert.notEqual(checkDeletable('/usr/local'), null);
});

test('상대경로와 존재하지 않는 폴더는 거부된다', () => {
  assert.notEqual(checkDeletable('some/relative/path'), null);
  assert.notEqual(checkDeletable(join(homedir(), 'definitely-not-here-9f3a')), null);
});

test('홈 아래의 평범한 프로젝트 폴더는 삭제 가능', { skip: !safeDir && '격리 안에서는 홈에 폴더를 만들 수 없음' }, () => {
  assert.equal(checkDeletable(safeDir), null);
  assert.equal(checkDeletable(join(safeDir, 'sub')), null);
});

test('확인 문구는 폴더명과 일치해야 한다', () => {
  assert.equal(folderNameOf('/Users/me/practice1'), 'practice1');
  assert.equal(folderNameOf('/Users/me/practice1/'), 'practice1');
});
