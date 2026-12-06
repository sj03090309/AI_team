import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A verification server is started with `GITHUB_TOKEN= GH_TOKEN=` to keep it
 * away from GitHub. An empty value must read as "not connected" — it used to
 * count as a configured token, so the submit-time check promised a PR.
 */
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'aiteam-gh-empty-')), 'test.sqlite');
process.env.GITHUB_TOKEN = '';
process.env.GH_TOKEN = '  ';

const { githubEnabled } = await import('../src/git/github.js');
const { getGithubToken } = await import('../src/config.js');

test('빈 GitHub 토큰은 연결 안 됨으로 본다', () => {
  assert.equal(getGithubToken(), null);
  assert.equal(githubEnabled(), false);
  assert.equal(process.env.GITHUB_TOKEN, undefined, 'still removed from the agents’ environment');
});
