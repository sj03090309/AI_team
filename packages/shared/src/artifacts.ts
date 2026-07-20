import { z } from 'zod';

/**
 * Artifact type discriminator shared across the pipeline.
 */
export const artifactTypeSchema = z.enum(['plan', 'diff', 'review', 'test-result']);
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
 * Test result artifact payload produced by the tester agent.
 * Schema only in v0.1 — the test execution pipeline is not wired up yet.
 */
export const testResultPayloadSchema = z.object({
  framework: z.string(),
  total: z.number(),
  passed: z.number(),
  failed: z.number(),
  failures: z.array(
    z.object({
      name: z.string(),
      message: z.string(),
    }),
  ),
  rawOutput: z.string(),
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
  diff: diffPayloadSchema,
  review: reviewPayloadSchema,
  'test-result': testResultPayloadSchema,
} as const satisfies Record<ArtifactType, z.ZodTypeAny>;
