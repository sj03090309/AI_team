import type { MissionPreset } from './feature-dev.js';

/**
 * "UI 개발" mission: planner -> frontend -> reviewer.
 *
 * Deliberately a separate preset rather than an extra stage inside
 * feature-dev: the pipeline keys produced artifacts by type (see
 * orchestrator/pipeline.ts `artifactsByType`, and the resume path that skips
 * a stage once its artifact exists), so two stages both producing 'diff' in
 * one preset would make the second stage look already-done on resume.
 * One 'diff' producer per preset keeps hand-offs and resume correct.
 */
export const frontendDevPreset: MissionPreset = {
  name: 'frontend-dev',
  stages: [
    { stage: 'pm', consumes: [], produces: 'plan', permissionMode: 'plan', maxTurns: 18 },
    { stage: 'designer', consumes: ['plan'], produces: 'design', permissionMode: 'plan', maxTurns: 16 },
    { stage: 'frontend', consumes: ['plan', 'design'], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 36 },
    { stage: 'techlead', consumes: ['plan', 'diff'], produces: 'review', permissionMode: 'plan', maxTurns: 22 },
  ],
};
