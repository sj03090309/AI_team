import { z } from 'zod';

/**
 * M59 질문 카드 (ask_owner). A Claude teammate that hits a genuinely open
 * decision mid-stage can ask the owner instead of guessing. The run never
 * blocks on it: the question waits a few minutes (prompt cache stays warm),
 * then the teammate goes on with the default it proposed, and that choice is
 * kept as an assumption ('assumed') the owner can read afterwards.
 *
 * Endpoints: GET /api/questions (open ones), GET /api/runs/:id/questions
 * (everything a run asked), POST /api/questions/:id/answer { answer }.
 */

export const OWNER_QUESTION_STATUSES = ['open', 'answered', 'assumed', 'cancelled'] as const;
export type OwnerQuestionStatus = (typeof OWNER_QUESTION_STATUSES)[number];

export const ownerQuestionSchema = z.object({
  id: z.string(),
  runId: z.string(),
  /** The task that owns the run, when there is one. */
  taskId: z.string().nullable(),
  stage: z.string(),
  /** The teammate who asked (pm, backend, ...). */
  role: z.string(),
  question: z.string(),
  /** Short choices the teammate offered; may be empty (free answer only). */
  options: z.array(z.string()),
  /** What the teammate does when nobody answers in time. */
  defaultAnswer: z.string(),
  /** Why it matters, in the teammate's words; null when not given. */
  why: z.string().nullable(),
  status: z.enum(OWNER_QUESTION_STATUSES),
  /** The owner's answer, or the default once it was assumed; null while open or when withdrawn. */
  answer: z.string().nullable(),
  createdAt: z.string(),
  /** When the teammate stops waiting and goes on with the default. */
  deadlineAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type OwnerQuestion = z.infer<typeof ownerQuestionSchema>;

/** POST /api/questions/:id/answer — how long an answer may be. */
export const QUESTION_ANSWER_MAX_CHARS = 1000;

/** WS: a teammate asked the owner something; it is waiting for an answer. */
export const questionAskedEventSchema = z.object({
  type: z.literal('question-asked'),
  question: ownerQuestionSchema,
});
export type QuestionAskedEvent = z.infer<typeof questionAskedEventSchema>;

/** WS: a question stopped waiting — answered, gone on with the default, or withdrawn. */
export const questionResolvedEventSchema = z.object({
  type: z.literal('question-resolved'),
  question: ownerQuestionSchema,
});
export type QuestionResolvedEvent = z.infer<typeof questionResolvedEventSchema>;
