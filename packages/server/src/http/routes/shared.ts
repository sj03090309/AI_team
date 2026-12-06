import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * A task's workspacePath is where unattended agents will write files and where
 * every stage runs `git add -A && git commit`. A typo'd path used to be
 * accepted silently and either crashed deep inside the pipeline or — worse —
 * pointed the agents at a real project and swallowed the user's uncommitted
 * work into an agent commit. Validate up front, at submit time, when the
 * human is still around to read the error.
 */
export function validateWorkspacePath(p: string): string | null {
  if (!isAbsolute(p)) return '작업 폴더는 절대경로여야 해요 (예: /Users/me/my-project)';
  const abs = resolve(p);
  if (!existsSync(abs)) return `폴더가 존재하지 않아요: ${abs}`;
  if (!statSync(abs).isDirectory()) return `폴더가 아니라 파일이에요: ${abs}`;

  const home = homedir();
  // Never the filesystem root, the home directory itself, or any ancestor of
  // home — `git add -A` there would sweep up the user's entire life.
  const relFromWs = relative(abs, home);
  const homeInsideWs = relFromWs === '' || (!relFromWs.startsWith('..') && !isAbsolute(relFromWs));
  if (abs === '/' || homeInsideWs) {
    return '홈 디렉터리나 그 상위 폴더는 작업 폴더로 쓸 수 없어요 — 프로젝트 폴더를 지정하세요';
  }

  if (!existsSync(join(abs, '.git'))) {
    return `git 저장소가 아니에요: ${abs} — 해당 폴더에서 "git init" 후 다시 등록하세요 (git 이력이 진행상황 저장소예요)`;
  }
  return null;
}
