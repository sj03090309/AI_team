import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { config } from '../config.js';
import { gitErrorOutput, runGit, shortGitOutput } from '../git/exec.js';
import { gitEntries, projectPaths, sandboxEnabled } from './sandbox.js';

/** The `.git` of each work tree this server added: one can turn up inside another run's folder. */
const ours = new Set<string>();

export function noteServerWorktree(path: string): void {
  ours.add(`file ${readFileSync(join(path, '.git'), 'utf8')}`);
}

/**
 * git runs what a repository's config names, and the owner's git enters one made
 * inside their folder as soon as the folder lists it. The sandbox writes no
 * `.git` there, but a folder holding one can still be moved in from outside. So
 * call this before project code runs in `cwd`; what it returns, called
 * afterwards, sets aside each `.git` that appeared or was swapped since (kept
 * beside the database, not deleted) and returns the folders they were in.
 * With the sandbox off, a project may make repositories of its own: nothing is done.
 */
export function watchNestedRepos(cwd: string): () => string[] {
  const root = sandboxEnabled() ? projectPaths(cwd).roots.at(-1) : undefined;
  if (!root) return () => [];
  const before = identify(root);
  return () => {
    const made = [...identify(root)]
      .filter(([path, is]) => before.get(path) !== is && !ours.has(is))
      .map(([path]) => path);
    // All of them first: nothing below may keep the next one in place.
    for (const path of made) setAside(join(root, path));
    for (const path of made) if (!before.has(path)) unlist(root, dirname(path));
    const folders = made.map((path) => dirname(path));
    if (folders.length) console.warn(`[sandbox] 작업 중에 생긴 안쪽 git 저장소를 치웠어요: ${folders.join(', ')}`);
    return folders;
  };
}

/** Each `.git` inside `root`, and what tells it apart from another in the same place. */
function identify(root: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of gitEntries(root)) {
    // The owner's Claude Code makes work trees in here; project code cannot write it.
    if (path.toLowerCase().startsWith(`.claude${sep}`)) continue;
    try {
      const at = join(root, path);
      const stat = lstatSync(at);
      // A pointer rewritten with the same words is the same pointer.
      found.set(
        path,
        stat.isSymbolicLink()
          ? `link ${readlinkSync(at)}`
          : stat.isFile() && stat.size < 4096
            ? `file ${readFileSync(at, 'utf8')}`
            : `${stat.dev}:${stat.ino}`,
      );
    } catch {
      found.set(path, 'unreadable');
    }
  }
  return found;
}

function setAside(dotGit: string): void {
  const folder = join(dirname(resolve(config.dbPath)), 'quarantine');
  mkdirSync(folder, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(dotGit, join(folder, name));
    return;
  } catch {
    // These files are the server's own user's: what was set to stop it is lifted.
    try {
      execFileSync('/usr/bin/chflags', ['-h', 'nouchg', dirname(dotGit), dotGit], { stdio: 'ignore' });
    } catch {
      /* not macOS, or nothing to lift */
    }
    const parent = dirname(dotGit);
    chmodSync(parent, statSync(parent).mode | 0o700);
  }
  try {
    renameSync(dotGit, join(folder, name));
  } catch {
    // Another disk: broken where it is. The new name cannot have been taken.
    if (lstatSync(dotGit).isDirectory()) renameSync(join(dotGit, 'HEAD'), join(dotGit, `HEAD.off-${name}`));
    else unlinkSync(dotGit);
  }
}

/** If git lists the folder as a repository, it goes back to being a folder of files. */
function unlist(root: string, folder: string): void {
  // A folder's name is a name, never a pattern.
  const git = (...args: string[]) => runGit(root, ['--literal-pathspecs', ...args, '--', folder], { stderr: 'capture' });
  try {
    const listed = git('ls-files', '-s', '-z')
      .split('\0')
      .some((entry) => entry.startsWith('160000 ') && entry.slice(entry.indexOf('\t') + 1) === folder);
    if (listed) git('rm', '--cached', '-q', '-f');
  } catch (err) {
    console.warn(`[sandbox] ${folder}를 git 목록에서 빼지 못했어요: ${shortGitOutput(gitErrorOutput(err))}`);
  }
}
