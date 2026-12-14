import type { ArtifactType, DiffPayload } from '@aiteam/shared';
import { getGithubToken } from '../config.js';
import { updateRunPr } from '../db/runs.js';
import { getRunBaseSha, getRunOrigin } from '../db/run-stages.js';
import { secretsInCommits, secretsInText } from './change-checks.js';
import { gitHeadSha } from './workspace-git.js';
import { truncate } from './context.js';
import { verdictNeedsRework } from './rework.js';
import { parseReviewVerdict } from './verdicts.js';
import {
  branchNameFor,
  createPullRequest,
  getDefaultBranch,
  githubEnabled,
  parseOrigin,
  pushBranch,
} from '../git/github.js';

/**
 * Types whose payload is a git diff — 'ui-diff' is the frontend's own code
 * artifact, 'test-fix' the fix pass after the server's test run failed (M59).
 */
export const CODE_ARTIFACTS: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework', 'test-fix']);

/**
 * Pushes an `aiteam/...` branch and opens a PR, when:
 * - a GitHub token is configured,
 * - the workspace has a GitHub origin,
 * - the run produced code, and
 * - the tech lead's verdict was a plain 승인 (반려/조건부 승인 means the code
 *   is known to need changes — publishing that would just create noise — and a
 *   review with no readable verdict is not an approval, M62).
 *
 * Merging is deliberately NOT done here. The owner merges with one click in
 * the UI; an unattended overnight run must not land code on the default
 * branch without a human ever seeing it.
 */
export async function publishIfApproved(params: {
  runId: string;
  task: string;
  workspacePath: string;
  artifactsByType: Map<ArtifactType, { id: string; producedBy: string; payload: unknown }>;
}): Promise<void> {
  const { runId, task, workspacePath, artifactsByType } = params;
  if (!githubEnabled()) return;

  if (!runChangedFiles(artifactsByType)) {
    console.log('[pipeline] 바뀐 파일이 없어 PR을 만들지 않았어요');
    return;
  }

  const reviewText = (artifactsByType.get('review')?.payload as { summary?: string } | undefined)?.summary ?? '';
  if (parseReviewVerdict(reviewText) !== 'approved') {
    console.log('[pipeline] 테크리드 승인이 아니라 PR을 만들지 않았어요');
    return;
  }

  await publishRun({ runId, task, workspacePath, reviewText });
}

/** A push held back on purpose — its message is meant for the owner. */
export class PublishBlockedError extends Error {}

/** A push held back to keep a secret off GitHub (M62). */
export class SecretBlockedError extends PublishBlockedError {}

/**
 * Whether any code stage of this run actually changed a file.
 *
 * Having a code artifact is not enough: an engineer who finds the work already
 * done still produces one, with no files in it. Publishing that pushed the
 * folder's existing tip as a "new" PR — a duplicate of whatever earlier PR was
 * still open (one real case opened PR #4 identical to the unmerged #3).
 */
export function runChangedFiles(artifactsByType: Map<ArtifactType, { payload: unknown }>): boolean {
  return [...CODE_ARTIFACTS].some(
    (t) => ((artifactsByType.get(t)?.payload as DiffPayload | undefined)?.filesChanged?.length ?? 0) > 0,
  );
}

/**
 * Pushes a run's result to an `aiteam/...` branch and opens the PR. Returns
 * the PR url, or null when there is nowhere to publish (no token, no GitHub
 * origin). Throws on a push/API failure.
 *
 * Split out of publishIfApproved (M46) so a 봐주세요 task the owner accepts
 * as-is can be published too — the owner's "괜찮아요" is the approval there.
 *
 * `commit` pins what gets published: by the time the owner accepts, a later
 * task in the same folder may have committed on top, and pushing HEAD would
 * smuggle that work into this run's PR.
 */
export async function publishRun(params: {
  runId: string;
  task: string;
  workspacePath: string;
  reviewText: string;
  commit?: string;
  acceptedByOwner?: boolean;
}): Promise<string | null> {
  const { runId, task, workspacePath, reviewText, commit, acceptedByOwner } = params;
  const ref = parseOrigin(workspacePath);
  if (!ref) return null; // no GitHub remote — nothing to push to
  const token = getGithubToken();
  if (!token) return null;

  // The work must go where the folder pointed when the run began: an origin
  // changed since then could send the code to someone else's repository.
  const started = getRunOrigin(runId);
  const now = `${ref.owner}/${ref.repo}`;
  if (started && started.toLowerCase() !== now.toLowerCase()) {
    throw new PublishBlockedError(
      `작업을 시작할 때의 저장소(${started})와 지금 origin(${now})이 달라서 GitHub에는 올리지 않았어요. 직접 바꾼 거라면 git push로 올려 주세요.`,
    );
  }

  // M62: once a secret is pushed it is out. Every commit this would send is
  // checked, whoever asked for the push — the owner accepting the work included.
  const secrets = secretsInCommits(workspacePath, getRunBaseSha(runId), commit ?? gitHeadSha(workspacePath));
  if (secrets === 'found') {
    throw new SecretBlockedError(
      '올릴 커밋의 내용이나 설명(앞 작업 것 포함)에 비밀값으로 보이는 내용이 있어 GitHub에는 올리지 않았어요. 그 키는 새로 발급받고, 커밋에서 지운 뒤 직접 올려 주세요.',
    );
  }
  if (secrets === 'unknown') {
    throw new SecretBlockedError(
      '커밋에 비밀값이 없는지 확인하지 못해 GitHub에는 올리지 않았어요. 원격을 한 번도 가져오지 않은 폴더라면 git fetch 뒤에 다시 해 주세요.',
    );
  }

  const title = task.split('\n')[0].slice(0, 60);
  const branch = branchNameFor(title, runId);
  const body = [
    '이 PR은 AI 개발팀이 자동으로 만들었어요.',
    '',
    `**작업**: ${task.split('\n')[0]}`,
    '',
    // 봐주세요 has other causes than the lead (tests, QA, no verdict): only say
    // the lead asked for changes when the review says so (M62).
    ...(acceptedByOwner
      ? [
          verdictNeedsRework(reviewText)
            ? '> 팀장은 수정을 요구했지만, 오너가 확인하고 이대로 받아들였어요.'
            : '> 확인이 필요하다고 표시된 작업이었지만, 오너가 확인하고 이대로 받아들였어요.',
          '',
        ]
      : []),
    '### 테크리드 리뷰',
    truncate(reviewText, 1500),
    '',
    '---',
    '_머지는 사람이 확인 후 진행하세요._',
  ].join('\n');

  // M62: the PR's own words go out too (the title and branch come from the first
  // line). The uncut review is read as well — half a key is no longer recognised.
  const inText = secretsInText([task.split('\n')[0], reviewText, body].join('\n'));
  if (inText.length > 0) {
    throw new SecretBlockedError(
      `PR 제목·본문이 될 작업 설명이나 팀장 리뷰에 비밀값으로 보이는 내용(${inText.join(', ')})이 있어 GitHub에는 올리지 않았어요. 그 키는 새로 발급받아 주세요.`,
    );
  }

  pushBranch(workspacePath, ref, branch, token, commit);
  const baseBranch = await getDefaultBranch(ref, token);

  const pr = await createPullRequest(ref, token, { head: branch, base: baseBranch, title: `[AI팀] ${title}`, body });
  updateRunPr(runId, { number: pr.number, url: pr.url, branch });
  console.log(`[pipeline] PR 생성 완료: ${pr.url}`);
  return pr.url;
}
