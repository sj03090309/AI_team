import { z } from 'zod';
import type { Task } from './task.js';

/**
 * M56-②: the owner reads the run's changed code, leaves a comment on single
 * lines, and hands the whole set back to the team as a follow-up task.
 * Shared so the server validates exactly what the dashboard sends, and both
 * sides render the comments into the prompt the same way.
 */

export const REVIEW_COMMENTS_MAX = 50;
export const REVIEW_COMMENT_TEXT_MAX = 1000;
export const REVIEW_NOTE_MAX = 2000;
/** The quoted line is context for the agent, not the instruction — kept short. */
const LINE_TEXT_MAX = 2000;
const LINE_TEXT_SHOWN = 160;

export const REVIEW_COMMENTS_HEADING = '## 오너 리뷰 코멘트 — 아래를 고쳐 주세요';

export const reviewCommentSchema = z.object({
  /** Path as the run's code artifacts list it in `filesChanged`. */
  file: z.string().min(1, '파일 이름이 비어 있어요').max(1000),
  /** 1-based line number on `side`: the file after the change ('new') or before it ('old', for a removed line). */
  line: z.number().int().min(1).max(10_000_000),
  side: z.enum(['new', 'old']),
  /** The line's content as the diff showed it, without the +/-/space prefix. */
  lineText: z.string().max(LINE_TEXT_MAX),
  text: z
    .string()
    .trim()
    .min(1, '코멘트 내용이 비어 있어요')
    .max(REVIEW_COMMENT_TEXT_MAX, `코멘트 하나는 ${REVIEW_COMMENT_TEXT_MAX}자까지 쓸 수 있어요`),
});
export type ReviewComment = z.infer<typeof reviewCommentSchema>;

export const reviewCommentsRequestSchema = z.object({
  comments: z
    .array(reviewCommentSchema)
    .min(1, '코멘트를 하나 이상 남겨 주세요')
    .max(REVIEW_COMMENTS_MAX, `코멘트는 한 번에 ${REVIEW_COMMENTS_MAX}개까지 보낼 수 있어요`),
  note: z.string().max(REVIEW_NOTE_MAX, `전체 메모는 ${REVIEW_NOTE_MAX}자까지 쓸 수 있어요`).optional(),
});
export type ReviewCommentsRequest = z.infer<typeof reviewCommentsRequestSchema>;

/** POST /api/tasks/:id/review-comments → 201. */
export interface ReviewCommentsResponse {
  /** The follow-up task that carries the comments. */
  task: Task;
  /** True when the parent was 봐주세요 and is now marked completed (the owner reviewed it). */
  acceptedParent: boolean;
  /** Set when accepting the parent also opened its PR. */
  prUrl: string | null;
  /** Accepting worked but publishing the PR did not — said, not thrown. */
  publishError: string | null;
}

/** `code` in markdown, using a longer fence when the line itself has backticks. */
function inlineCode(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '(빈 줄)';
  const shown = flat.length > LINE_TEXT_SHOWN ? `${flat.slice(0, LINE_TEXT_SHOWN).trimEnd()}…` : flat;
  return shown.includes('`') ? `\`\` ${shown} \`\`` : `\`${shown}\``;
}

/**
 * The comments as the block the team reads:
 *
 *   ## 오너 리뷰 코멘트 — 아래를 고쳐 주세요
 *   - src/a.ts:42 `const x = 1;` → 이름을 더 알아보기 쉽게
 *
 * Grouped by file in the order the owner first commented on it, then by line,
 * so the list reads top to bottom like the code. A removed line is marked —
 * its number is from the file before the change.
 */
export function formatReviewComments(
  comments: ReadonlyArray<Pick<ReviewComment, 'file' | 'line' | 'side' | 'lineText' | 'text'>>,
  note?: string,
): string {
  const fileOrder = new Map<string, number>();
  for (const c of comments) if (!fileOrder.has(c.file)) fileOrder.set(c.file, fileOrder.size);
  const sorted = comments
    .map((c, i) => ({ c, i }))
    .sort(
      (a, b) =>
        fileOrder.get(a.c.file)! - fileOrder.get(b.c.file)! ||
        a.c.line - b.c.line ||
        (a.c.side === b.c.side ? 0 : a.c.side === 'old' ? -1 : 1) ||
        a.i - b.i,
    )
    .map(({ c }) => c);

  const lines = sorted.map((c) => {
    const where = `${c.file}:${c.line}${c.side === 'old' ? ' (지운 줄)' : ''}`;
    // A multi-line comment stays inside its bullet.
    const text = c.text.trim().split(/\r?\n/).join('\n  ');
    return `- ${where} ${inlineCode(c.lineText)} → ${text}`;
  });

  const parts = [
    REVIEW_COMMENTS_HEADING,
    '오너가 바뀐 코드를 직접 읽고 줄마다 남긴 코멘트예요. 줄 번호는 그 단계가 끝났을 때 기준이라 조금 어긋날 수 있으니, 함께 적힌 줄 내용으로 위치를 찾아 주세요. 코멘트를 모두 반영해 주세요.',
    lines.join('\n'),
  ];
  const memo = note?.trim();
  if (memo) parts.push(`### 오너의 전체 메모\n${memo}`);
  return parts.join('\n\n');
}
