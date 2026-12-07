/**
 * What `pnpm test` runs: every test/*.test.ts, the same way `tsx --test` would
 * (one process per file, several at once, spec output), except that the
 * slowest files start first.
 *
 * `tsx --test` starts files in alphabetical order, so the slow scheduler and
 * worktree files (s…, w…) began last and the whole run waited on them while the
 * other workers sat idle. Started first, they finish under cover of the many
 * quick files. A file missing from SLOW_FIRST just runs in alphabetical order
 * after them — the list only has to be roughly right, never complete.
 *
 * `pnpm test test/a.test.ts test/b.test.ts` runs only those files.
 */
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

/** Slowest first, as measured on a full run (M61). */
const SLOW_FIRST = [
  'stages-rollback.test.ts',
  'local-merge.test.ts',
  'local-merge-scheduler.test.ts',
  'worktree-scheduler.test.ts',
  'folder-health.test.ts',
  'live-pipeline.test.ts',
  'plan-gate.test.ts',
  'test-gate.test.ts',
  'folder-health-scheduler.test.ts',
  'attachments.test.ts',
  'retry-rejected-run.test.ts',
  'spend-trim.test.ts',
  'scheduler-wake.test.ts',
  'study-yields.test.ts',
  'usage-gate.test.ts',
  'plan-approval.test.ts',
  'scheduler-concurrency.test.ts',
  'handoff.test.ts',
  'worktree-resume.test.ts',
  'worktree-routes.test.ts',
  'study-dormant.test.ts',
  'worktree-git.test.ts',
];

// Every commit the tests make (about 500 a run) also started a
// `git maintenance run --auto` just to decide there was nothing to do. Throwaway
// repos never need it. Env-only, so a file that sets its own GIT_CONFIG_* wins.
if (process.env.GIT_CONFIG_COUNT === undefined) {
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'maintenance.auto';
  process.env.GIT_CONFIG_VALUE_0 = 'false';
}

const testDir = dirname(fileURLToPath(import.meta.url));
const rank = (file: string) => {
  const i = SLOW_FIRST.indexOf(file);
  return i === -1 ? SLOW_FIRST.length : i;
};

const picked = process.argv.slice(2);
const files = picked.length
  ? picked.map((f) => resolve(f))
  : readdirSync(testDir)
      .filter((f) => f.endsWith('.test.ts'))
      .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
      .map((f) => join(testDir, f));

run({ files, concurrency: Math.max(1, availableParallelism() - 1) })
  .on('test:fail', () => {
    process.exitCode = 1;
  })
  .compose(spec)
  .pipe(process.stdout);
