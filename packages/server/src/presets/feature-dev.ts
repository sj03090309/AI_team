import type { ArtifactType, Difficulty } from '@aiteam/shared';
import type { PermissionMode } from '../engine/claude-agent.js';
import type { StageDifficultyPreset } from '../router/index.js';

export interface StageDefinition {
  /** Stage name — matches an agent's `name` in `.claude/agents/*.md`. */
  stage: string;
  /**
   * Optional difficulty override for this stage. If omitted, the router
   * seeds the difficulty from the agent's own frontmatter `model:` value
   * (see router.tierToDifficultySeed).
   */
  difficultyOverride?: Difficulty;
  /** Parent artifact type(s) this stage consumes as its only context. Empty = task description only. */
  consumes: ArtifactType[];
  /** Artifact type this stage produces. */
  produces: ArtifactType;
  /**
   * Claude Agent SDK permission mode for this stage's agentic session.
   * 'plan' = read-only exploration, no file mutations (planner/reviewer);
   * 'acceptEdits' = auto-approved file edits scoped to the workspace cwd
   * (coder). NOTE: the SDK's own doc comment for 'plan' just says "no
   * execution of tools", which is a bit ambiguous about whether read-only
   * tools (Read/Grep/Glob) still run — treated here as read-allowed/
   * mutation-blocked per general Claude Code plan-mode semantics, but this
   * wasn't in the verified spike data. Worth a quick confirmation before
   * relying on it for a real unattended run — see M6 report.
   */
  permissionMode: PermissionMode;
  /** Max tool-use turn round-trips for this stage — keeps quota usage bounded (Pro limits are tight). Initial conservative guesses; tune once real usage is observed. */
  maxTurns: number;
}

export interface MissionPreset {
  name: string;
  stages: StageDefinition[];
}

/**
 * "기능 개발" (feature development) mission: planner -> coder -> reviewer.
 * planner consumes nothing but the task description; coder consumes the
 * plan; reviewer consumes the diff.
 */
export const featureDevPreset: MissionPreset = {
  name: 'feature-dev',
  stages: [
    { stage: 'planner', consumes: [], produces: 'plan', permissionMode: 'plan', maxTurns: 18 },
    { stage: 'coder', consumes: ['plan'], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 34 },
    { stage: 'reviewer', consumes: ['diff'], produces: 'review', permissionMode: 'plan', maxTurns: 22 },
  ],
};

/** Builds the router's StageDifficultyPreset map from a mission preset's per-stage overrides. */
export function buildDifficultyPreset(preset: MissionPreset): StageDifficultyPreset {
  const result: StageDifficultyPreset = {};
  for (const stageDef of preset.stages) {
    if (stageDef.difficultyOverride) {
      result[stageDef.stage] = stageDef.difficultyOverride;
    }
  }
  return result;
}
