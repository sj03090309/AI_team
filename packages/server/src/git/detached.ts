import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from './exec.js';

/**
 * Where the git commands that carry the GitHub token run: a throwaway bare
 * repository that borrows `folder`'s objects and nothing else of it.
 *
 * Agents can write the folder's `.git/config` and hooks, and either is enough
 * to take the token — `url.*.insteadOf`, `http.proxy` and `credential.helper`
 * send it somewhere else, a `pre-push` hook is run with it in sight. From here
 * only the owner's own global and system git settings apply.
 *
 * `use` gets the repository and the flags every command in it must start with.
 */
export function withDetachedRepo<T>(folder: string, use: (repo: string, flags: string[]) => T): T {
  const ask = (...args: string[]) => runGit(folder, ['rev-parse', ...args], { stderr: 'capture' });
  // Absolute as git sees it: `folder` may be a symlink into the repository.
  const path = (name: string) => ask('--path-format=absolute', '--git-path', name);
  const repo = mkdtempSync(join(tmpdir(), 'aiteam-git-'));
  try {
    const format = ask('--show-object-format');
    runGit(repo, ['init', '-q', '--bare', '--template=', `--object-format=${format}`, '.'], { stderr: 'capture', own: true });
    writeFileSync(join(repo, 'objects', 'info', 'alternates'), `${path('objects')}\n`);
    // Without it git would look for the parents a shallow clone never fetched.
    const shallow = path('shallow');
    if (existsSync(shallow)) copyFileSync(shallow, join(repo, 'shallow'));
    return use(repo, [
      `--git-dir=${repo}`,
      '-c', 'core.hooksPath=/dev/null',
      // Borrowing objects makes git list the lender's refs by running a second
      // git inside the folder, which would read its config after all.
      '-c', 'core.alternateRefsCommand=true',
      // Background upkeep would still be writing here when the folder is removed.
      '-c', 'maintenance.auto=false',
      '-c', 'gc.auto=0',
    ]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
