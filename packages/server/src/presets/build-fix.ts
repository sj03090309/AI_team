import type { MissionPreset } from './feature-dev.js';

/**
 * "빌드/설정 수리" mission: pm -> devops -> techlead.
 *
 * For broken builds, dependency problems, config/tooling work — the devops
 * engineer's beat, where feature presets would waste a QA testing stage on
 * something whose proof is simply "the build command exits 0 again" (which
 * devops runs itself and techlead re-runs before the verdict).
 */
export const buildFixPreset: MissionPreset = {
  name: 'build-fix',
  stages: [
    { stage: 'pm', consumes: [], produces: 'plan', permissionMode: 'plan', maxTurns: 14 },
    { stage: 'devops', consumes: ['plan'], produces: 'diff', permissionMode: 'acceptEdits', maxTurns: 32 },
    { stage: 'techlead', consumes: ['plan', 'diff'], produces: 'review', permissionMode: 'plan', maxTurns: 18 },
  ],
};
