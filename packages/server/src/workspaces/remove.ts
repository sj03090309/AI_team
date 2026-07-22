import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** This repo's own root — the runner must never be able to delete itself. */
const SELF_ROOT = resolve(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..'));

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Refuses any path whose deletion would be catastrophic rather than merely
 * destructive. The delete button sits in a list the operator clicks through
 * routinely, so "are you sure?" is not enough on its own — these are the
 * cases no confirmation should be able to unlock.
 */
export function checkDeletable(workspacePath: string): string | null {
  if (!isAbsolute(workspacePath)) return '절대경로가 아니에요';
  const abs = resolve(workspacePath);
  if (!existsSync(abs)) return `이미 없는 폴더예요: ${abs}`;
  if (!statSync(abs).isDirectory()) return '폴더가 아니에요';

  const home = homedir();
  if (abs === '/' || abs === home) return '홈 디렉터리나 루트는 삭제할 수 없어요';
  if (isInside(abs, home)) return '홈 디렉터리를 포함하는 상위 폴더는 삭제할 수 없어요';
  if (!isInside(home, abs)) return '홈 디렉터리 밖의 폴더는 삭제할 수 없어요';

  // The runner lives here. Deleting it mid-run would take the server, the
  // queue database, and this very safeguard with it.
  if (isInside(abs, SELF_ROOT) || abs === SELF_ROOT) {
    return '이 프로그램 자신(aiteam)은 삭제할 수 없어요';
  }
  return null;
}

/**
 * Moves the workspace to the macOS Trash rather than unlinking it.
 *
 * A misclick here costs a whole project, and the Trash makes that recoverable
 * for the price of one command. `/usr/bin/trash` ships with macOS; if it is
 * missing we refuse instead of silently falling back to an unrecoverable
 * delete — quietly upgrading "recoverable" to "gone forever" is exactly the
 * kind of surprise this path must not have.
 */
export function moveToTrash(workspacePath: string): void {
  const abs = resolve(workspacePath);
  if (!existsSync('/usr/bin/trash')) {
    throw new Error(
      '휴지통 명령(/usr/bin/trash)을 찾을 수 없어 삭제를 중단했어요. Finder에서 직접 옮겨주세요.',
    );
  }
  execFileSync('/usr/bin/trash', [abs], { encoding: 'utf-8' });
}

/**
 * Reads the workspace's GitHub URL from its origin remote, normalised to a
 * browsable https URL. Returns null when there is no GitHub origin.
 */
export function githubUrlOf(workspacePath: string): string | null {
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: workspacePath,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(remote);
    return match ? `https://github.com/${match[1]}/${match[2]}` : null;
  } catch {
    return null; // no remote, not a repo, or git unavailable
  }
}

export function folderNameOf(workspacePath: string): string {
  return basename(resolve(workspacePath));
}
