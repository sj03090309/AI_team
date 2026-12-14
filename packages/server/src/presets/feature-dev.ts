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
   * Run even if an artifact of `produces` already exists (M44).
   *
   * The resume path skips a stage whose artifact is on disk, which is what
   * makes a paused run cheap to continue. The post-rework re-review is the one
   * stage that must ignore that: its whole job is to replace a verdict written
   * before the fix existed.
   */
  rerun?: boolean;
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
 * "기능 개발" (feature development) mission, structured like a real product
 * team: PM writes the spec with acceptance criteria, Backend implements it,
 * QA writes AND runs real tests against those criteria (acceptEdits +
 * Bash — an unrun test is a guess), and the Tech Lead gives the final
 * verdict with both the diff and the test results in hand.
 */
export const featureDevPreset: MissionPreset = {
  name: 'feature-dev',
  stages: [
    { stage: 'pm', consumes: [], produces: 'plan', permissionMode: 'plan', maxTurns: 18 },
    { stage: 'backend', consumes: ['plan'], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 34 },
    { stage: 'qa', consumes: ['plan', 'diff'], produces: 'test-result', permissionMode: 'acceptEdits', maxTurns: 28 },
    { stage: 'techlead', consumes: ['plan', 'diff', 'test-result'], produces: 'review', permissionMode: 'plan', maxTurns: 22 },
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
