/**
 * Helpers shared by the server tests. Not a test file itself — `pnpm test`
 * only picks up test/*.test.ts.
 *
 * Imports node built-ins only: test files call useTestDb() before they
 * dynamic-import anything from src/, because config.js reads the env at import
 * time. Importing src/ from here would break that order.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Points the server at a fresh SQLite file in its own temp folder and sets a
 * placeholder login token (config.js throws without one; it is never used for
 * a real call). `fakeEngine` turns on AITEAM_TEST_FAKE_ENGINE so stages run
 * the scripted fake instead of a model. Returns the temp folder.
 */
export function useTestDb(prefix: string, opts: { fakeEngine?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  process.env.DB_PATH = join(dir, 'db.sqlite');
  // Not the owner's real cache folder: one is made for every folder a test works in.
  process.env.AITEAM_CACHE_DIR = join(dir, 'cache');
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-token-for-tests';
  if (opts.fakeEngine) process.env.AITEAM_TEST_FAKE_ENGINE = '1';
  return dir;
}

/**
 * Runs git in `cwd` and returns its trimmed output. Takes the arguments either
 * spread (`git(cwd, 'add', '-A')`) or as arrays (`git(cwd, ['add', '-A'])`).
 */
export function git(cwd: string, ...args: Array<string | readonly string[]>): string {
  return execFileSync('git', args.flat(), { cwd, encoding: 'utf-8' }).trim();
}

/** A new git repo in a temp folder with one commit (the given files, or empty). */
export function initWorkspace(files: Record<string, string> = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), 'aiteam-ws-'));
  git(cwd, 'init', '-q', '.');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

/** Polls until `cond()` is true; fails the test with `what` after `ms`. */
export async function waitFor(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(20);
  }
  assert.fail(`시간 안에 안 됨: ${what}`);
}
