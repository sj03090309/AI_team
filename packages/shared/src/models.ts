import { z } from 'zod';

/**
 * Logical model tiers used across the pipeline. The actual model id for each
 * tier is loaded from env (see server/src/config.ts) so ids are never
 * hardcoded here — this just describes the shape of that mapping.
 */
export const modelTierSchema = z.enum(['haiku', 'sonnet', 'opus']);
export type ModelTier = z.infer<typeof modelTierSchema>;

/** Map of model tier -> concrete model id, populated from env at runtime. */
export const modelIdMapSchema = z.object({
  haiku: z.string(),
  sonnet: z.string(),
  opus: z.string(),
});
export type ModelIdMap = z.infer<typeof modelIdMapSchema>;

/** USD price per 1,000,000 tokens for a given model tier. */
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Multiplier applied to inputPerMTok for cache-read tokens. */
  cacheReadMultiplier: number;
  /** Multiplier applied to inputPerMTok for cache-write tokens. */
  cacheWriteMultiplier: number;
}

const CACHE_READ_MULTIPLIER = 0.1;
const CACHE_WRITE_MULTIPLIER = 1.25;

/** Price table keyed by model tier, USD per 1M tokens. */
export const MODEL_PRICING: Record<ModelTier, ModelPricing> = {
  opus: {
    inputPerMTok: 5,
    outputPerMTok: 25,
    cacheReadMultiplier: CACHE_READ_MULTIPLIER,
    cacheWriteMultiplier: CACHE_WRITE_MULTIPLIER,
  },
  sonnet: {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheReadMultiplier: CACHE_READ_MULTIPLIER,
    cacheWriteMultiplier: CACHE_WRITE_MULTIPLIER,
  },
  haiku: {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheReadMultiplier: CACHE_READ_MULTIPLIER,
    cacheWriteMultiplier: CACHE_WRITE_MULTIPLIER,
  },
};

/** Relative task difficulty, used to pick a model tier for a given step. */
export const difficultySchema = z.enum(['low', 'medium', 'high']);
export type Difficulty = z.infer<typeof difficultySchema>;
