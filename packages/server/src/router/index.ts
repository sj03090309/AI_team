import type { Difficulty, ModelIdMap, ModelTier } from '@aiteam/shared';

/** Tiers ordered from most to least capable — used for downgrade stepping. */
const TIER_ORDER: readonly ModelTier[] = ['opus', 'sonnet', 'haiku'];

/** difficulty -> model tier. low -> Haiku, medium -> Sonnet, high -> Opus. */
export function difficultyToTier(difficulty: Difficulty): ModelTier {
  switch (difficulty) {
    case 'high':
      return 'opus';
    case 'medium':
      return 'sonnet';
    case 'low':
      return 'haiku';
  }
}

/**
 * Seeds a difficulty from an agent's frontmatter `model:` value (see
 * agents/loader.ts). opus -> high, sonnet -> medium, haiku -> low.
 */
export function tierToDifficultySeed(tier: ModelTier): Difficulty {
  switch (tier) {
    case 'opus':
      return 'high';
    case 'sonnet':
      return 'medium';
    case 'haiku':
      return 'low';
  }
}

/** Per-stage difficulty overrides, keyed by stage/agent name (e.g. "coder", "reviewer"). */
export type StageDifficultyPreset = Partial<Record<string, Difficulty>>;

export interface ResolveDifficultyInput {
  /** Stage/agent name used to look up a preset override, e.g. the agent's `name`. */
  stage: string;
  /** The agent's own default model tier (from its frontmatter), used when no override applies. */
  agentDefaultModel: ModelTier;
  /** Optional preset that can override the difficulty for specific stages. */
  preset?: StageDifficultyPreset;
}

/** Resolves the difficulty for a stage, letting a preset override the agent's default. */
export function resolveDifficulty(input: ResolveDifficultyInput): Difficulty {
  const override = input.preset?.[input.stage];
  if (override) return override;
  return tierToDifficultySeed(input.agentDefaultModel);
}

export interface ResolvedModel {
  difficulty: Difficulty;
  tier: ModelTier;
  modelId: string;
}

/** Resolves the difficulty, tier, and concrete model id (from config) for a stage. */
export function resolveModel(input: ResolveDifficultyInput, models: ModelIdMap): ResolvedModel {
  const difficulty = resolveDifficulty(input);
  const tier = difficultyToTier(difficulty);
  return { difficulty, tier, modelId: models[tier] };
}

/** Steps a tier down one level (opus -> sonnet -> haiku). Returns null if already at the lowest tier. */
export function downgradeTier(tier: ModelTier): ModelTier | null {
  const index = TIER_ORDER.indexOf(tier);
  if (index === -1 || index === TIER_ORDER.length - 1) return null;
  return TIER_ORDER[index + 1];
}

/** Steps a difficulty down one level (high -> medium -> low). Returns null if already at the lowest. */
export function downgradeDifficulty(difficulty: Difficulty): Difficulty | null {
  const downgradedTier = downgradeTier(difficultyToTier(difficulty));
  return downgradedTier ? tierToDifficultySeed(downgradedTier) : null;
}
