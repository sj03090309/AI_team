import type { Difficulty, ModelIdMap, ModelTier } from '@aiteam/shared';
import { stripCodeRefs } from '../presets/signals.js';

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

/* ------------------------- model policy (M9) ------------------------- */

/**
 * Hard model policy, applied AFTER any difficulty/preset resolution:
 *
 * 1. Fable 5 is NEVER used. It's not a subscription-plan model for this
 *    account — a stray env value or future default slipping through would
 *    silently burn money. Anything with "fable" in the id is replaced by
 *    the Sonnet id, loudly.
 * 2. Only Opus and Sonnet run stages. The haiku tier still exists in the
 *    config map for historical reasons, but policy bumps it to Sonnet —
 *    Sonnet is the floor, Opus the ceiling.
 */
export function enforceModelPolicy(
  tier: ModelTier,
  models: ModelIdMap,
): { tier: ModelTier; modelId: string } {
  let effective: ModelTier = tier === 'haiku' ? 'sonnet' : tier;
  let modelId = models[effective];
  if (/fable/i.test(modelId)) {
    console.error(
      `[router] BLOCKED: model id "${modelId}" looks like Fable — policy forbids it; using Sonnet instead`,
    );
    effective = 'sonnet';
    modelId = models.sonnet;
  }
  // If even the sonnet id is somehow fable, refuse to run at all.
  if (/fable/i.test(modelId)) {
    throw new Error(`[router] MODEL_SONNET ("${modelId}") is a Fable id — fix your .env MODEL_* values`);
  }
  return { tier: effective, modelId };
}

export type Workload = 'light' | 'heavy';

/** Task phrasings that signal architecture-level work regardless of prompt length. */
const HEAVY_HINT =
  /리팩터|리팩토링|아키텍처|재설계|전면|전체 구조|마이그레이션|대규모|성능 최적화|보안 (감사|점검)|refactor|architect|redesign|migration|overhaul|rewrite/i;

/**
 * Sizes up a task so implementation stages can pick Opus vs Sonnet on their
 * own ("작업양에 맞게 알아서"). Deliberately a dumb, explainable heuristic —
 * an LLM call to choose an LLM would spend quota on the meta-question:
 *
 * - architecture-level keywords -> heavy
 * - a long task prompt (lots of requirements) -> heavy
 * - a very long PM spec -> heavy
 * - everything else -> light
 *
 * Only the first implementation pass acts on 'heavy' (see
 * WORKLOAD_UPGRADED_ARTIFACTS) — verification, planning and the fix passes
 * stay on Sonnet, where they're already strong.
 *
 * The spec line used to be 2800 characters (M60). An ordinary PM spec runs
 * 3.5k–6k, so nearly every planned run went to Opus on the spec alone — Opus
 * was 46% of the ledger. Only a spec far past the usual size counts now.
 *
 * `taskPrompt` must be the owner's own request (M59) — for a follow-up, the
 * new words only. The context a follow-up carries (earlier request, file
 * list, last review) is routinely past 600 characters and put a one-line
 * "…커밋해줘" on Opus. Names don't count either: a file in migrations/ is not
 * a migration job.
 */
export function assessWorkload(taskPrompt: string, specChars = 0): Workload {
  if (HEAVY_HINT.test(stripCodeRefs(taskPrompt))) return 'heavy';
  if (taskPrompt.length > 600) return 'heavy';
  if (specChars > HEAVY_SPEC_CHARS) return 'heavy';
  return 'light';
}

/** A PM spec longer than this alone makes the task heavy (M60: was 2800). */
export const HEAVY_SPEC_CHARS = 8000;

/**
 * The stages a heavy workload moves to Opus (M60): the first implementation
 * pass only. A rework or test-fix pass fixes named findings in code that
 * already exists — Sonnet's job, however big the task was.
 */
export const WORKLOAD_UPGRADED_ARTIFACTS: ReadonlySet<string> = new Set(['diff', 'ui-diff']);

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
