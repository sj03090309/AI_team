import { z } from 'zod';

/**
 * Artifact type discriminator shared across the pipeline.
 */
export const artifactTypeSchema = z.enum([
  'plan',
  'design',
  'diff',
  'ui-diff',
  'review',
  // Security engineer's findings (M16). A distinct type from 'review' so the
  // tech lead can consume both and the resume path treats them separately.
  'security-review',
  'test-result',
  'rework',
  'direction',
  // M59: the engineer's one fix pass after the server's own test run failed
  // (see server orchestrator/test-gate.ts) — a git diff, same shape as 'diff'.
  // Separate from 'rework' so it does not use up the tech lead's fix pass.
  'test-fix',
]);
export type ArtifactType = z.infer<typeof artifactTypeSchema>;

/**
 * Plan artifact payload produced by the planner agent.
 * As of M6, agents run as real agentic (tool-using) sessions rather than
 * single-turn JSON responses — this is deliberately loose (the agent's final
 * text output, stored verbatim as a summary) rather than a strict structured
 * schema, since we no longer parse/validate JSON out of the model's reply.
 */
export const planPayloadSchema = z.object({
  summary: z.string(),
});
export type PlanPayload = z.infer<typeof planPayloadSchema>;

/**
 * Diff artifact payload produced by the coder agent, derived from a git
 * checkpoint (see orchestrator/pipeline.ts) rather than from the model's
 * text output: `baseSha` is HEAD before the stage ran, `commitSha` is HEAD
 * after (equal to baseSha if the stage made no changes to commit).
 */
export const diffPayloadSchema = z.object({
  summary: z.string(),
  baseSha: z.string(),
  commitSha: z.string(),
  filesChanged: z.array(z.string()),
  patch: z.string(),
});
export type DiffPayload = z.infer<typeof diffPayloadSchema>;

/**
 * Review artifact payload produced by the reviewer agent. Loose/free-text
 * for the same reason as PlanPayload — see comment above.
 */
export const reviewPayloadSchema = z.object({
  summary: z.string(),
});
export type ReviewPayload = z.infer<typeof reviewPayloadSchema>;

/**
 * Design artifact payload produced by the designer stage in the frontend
 * pipeline — a written UI spec (layout, states, styling decisions) the
 * frontend engineer implements. Loose free-text like PlanPayload.
 */
export const designPayloadSchema = z.object({
  summary: z.string(),
});
export type DesignPayload = z.infer<typeof designPayloadSchema>;

/**
 * Test result artifact payload produced by the QA stage. Loose free-text —
 * QA runs as a real agentic session (writes test files, runs them via Bash)
 * and reports its outcome as prose; the original strict pass/fail schema
 * predates agentic stages and was never produced by anything.
 */
export const testResultPayloadSchema = z.object({
  summary: z.string(),
});
export type TestResultPayload = z.infer<typeof testResultPayloadSchema>;

/**
 * Common artifact envelope shared by every agent-produced artifact.
 * `payload` is generically typed here; use the per-type payload schemas
 * above to validate/parse the payload contents for a given `type`.
 */
export const artifactSchema = z.object({
  id: z.string(),
  runId: z.string(),
  type: artifactTypeSchema,
  producedBy: z.string(),
  parentIds: z.array(z.string()),
  createdAt: z.string(),
  payload: z.unknown(),
});
export type Artifact = z.infer<typeof artifactSchema>;

/** Map from artifact type to its payload schema, useful for dynamic validation. */
export const payloadSchemaByType = {
  plan: planPayloadSchema,
  design: designPayloadSchema,
  diff: diffPayloadSchema,
  // Same shape as 'diff'; a separate type so one fullstack run can carry a
  // backend code artifact AND a frontend one without either shadowing the other.
  'ui-diff': diffPayloadSchema,
  review: reviewPayloadSchema,
  // Security engineer's findings — free text, same shape as a review.
  'security-review': reviewPayloadSchema,
  'test-result': testResultPayloadSchema,
  // Engineer's fix pass after a 반려/조건부 승인 verdict — a git diff, same shape as 'diff'.
  rework: diffPayloadSchema,
  // CEO's direction verdict — free text, same shape as a review.
  direction: reviewPayloadSchema,
  // Engineer's fix pass after the server's test run failed — a git diff, same shape as 'diff'.
  'test-fix': diffPayloadSchema,
} as const satisfies Record<ArtifactType, z.ZodTypeAny>;
