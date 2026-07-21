import { buildFixPreset } from './build-fix.js';
import { featureDevPreset, type MissionPreset } from './feature-dev.js';
import { frontendDevPreset } from './frontend-dev.js';

/** Mission presets available to the API/scheduler. */
export const PRESETS: Record<string, MissionPreset> = {
  [featureDevPreset.name]: featureDevPreset,
  [frontendDevPreset.name]: frontendDevPreset,
  [buildFixPreset.name]: buildFixPreset,
};

export function resolvePreset(name: string): MissionPreset | undefined {
  return PRESETS[name];
}

export function listPresets(): MissionPreset[] {
  return Object.values(PRESETS);
}
