import type { FastifyInstance } from 'fastify';
import {
  formatReviewComments,
  reviewCommentsRequestSchema,
  type ArtifactType,
  type DiffPayload,
  type ReviewCommentsResponse,
  type TaskStatus,
} from '@aiteam/shared';
import { listArtifactsByRun } from '../../db/artifacts.js';
import { getTask } from '../../db/tasks.js';
import { precheckRequest } from '../../presets/precheck.js';
import { validateWorkspacePath } from './shared.js';
import { acceptAsIs, followUpTitleBase, hasNewerTaskInFolder, queueFollowUpTask } from './tasks.js';

const CODE_ARTIFACT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>(['diff', 'ui-diff', 'rework', 'test-fix']);

/**
 * 'completed' is the ordinary 이어서 작업 door. 'needs-review' is allowed too:
 * the owner has now read the code themselves, so the task counts as reviewed
 * (accepted as it is) and the comments carry what is left to fix.
 */
const REVIEWABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['completed', 'needs-review']);

/** Every file the run's code stages changed, in first-seen order. */
function runChangedFiles(runId: string): string[] {
  const files = new Set<string>();
  for (const a of listArtifactsByRun(runId)) {
    if (!CODE_ARTIFACT_TYPES.has(a.type)) continue;
    for (const f of (a.payload as DiffPayload | null)?.filesChanged ?? []) files.add(f);
  }
  return [...files];
}

/**
 * M56-②: "코멘트대로 다시 시키기". The owner reads the run's changed code in
 * the journey view, comments on single lines, and hands them back as one
 * follow-up task — the same path as POST /api/tasks/:id/follow-up, so the
 * team gets identical context, with the comments as the new request.
 */
export function registerReviewCommentRoutes(app: FastifyInstance): void {
  app.post('/api/tasks/:id/review-comments', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = reviewCommentsRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      // Our own messages are Korean; zod's built-in ones (wrong type, missing
      // field) are not, and mean the request itself was malformed.
      const message = first && /[가-힣]/.test(first.message) ? first.message : '보낸 코멘트 형식이 올바르지 않아요';
      return reply.code(400).send({ error: message, issues: parsed.error.issues });
    }

    const parent = getTask(id);
    if (!parent) return reply.code(404).send({ error: `작업 "${id}"을(를) 찾지 못했어요` });
    if (!REVIEWABLE.has(parent.status)) {
      return reply.code(409).send({ error: '끝났거나 봐달라고 한 작업에서만 코멘트로 다시 시킬 수 있어요. 작업이 끝난 뒤 다시 확인해 주세요.' });
    }
    if (hasNewerTaskInFolder(parent)) {
      return reply.code(409).send({ error: '이 폴더에 더 최근 작업이 있어요. 목록을 새로 확인하고 마지막 작업에서 코멘트를 남겨 주세요.' });
    }

    const changed = new Set(parent.runId ? runChangedFiles(parent.runId) : []);
    if (changed.size === 0) {
      return reply.code(409).send({ error: '이 작업에는 바뀐 코드가 없어서 코멘트로 다시 시킬 수 없어요.' });
    }
    const stray = parsed.data.comments.find((c) => !changed.has(c.file));
    if (stray) {
      return reply.code(400).send({ error: `"${stray.file}"은(는) 이 작업에서 바뀐 파일이 아니에요. 화면을 새로 고친 뒤 다시 남겨 주세요.` });
    }

    const workspaceError = validateWorkspacePath(parent.workspacePath);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const { comments, note } = parsed.data;
    // Queued before the accept's first await: a double click now meets the
    // newer-task guard instead of queueing the same comments twice.
    //
    // One engineer, always (M59): every comment already names the file and
    // line, so a planner, tests and a review on top would cost more than the
    // fix. The engineer is picked from the commented files (screen or server).
    // The submit-time check reads only what the owner wrote — the quoted code
    // lines are the project's, not a request.
    const task = queueFollowUpTask(
      parent,
      formatReviewComments(comments, note),
      `${followUpTitleBase(parent)} — 리뷰 코멘트 ${comments.length}개 반영`,
      {
        solo: true,
        precheck: precheckRequest([...comments.map((c) => c.text), note ?? ''].join('\n'), {
          engine: parent.engine,
          workspacePath: parent.workspacePath,
        }),
      },
    );

    let result: ReviewCommentsResponse = { task, acceptedParent: false, prUrl: null, publishError: null };
    if (parent.status === 'needs-review') {
      const { prUrl, publishError } = await acceptAsIs(parent);
      result = { ...result, acceptedParent: true, prUrl, publishError };
    }
    return reply.code(201).send(result);
  });
}
