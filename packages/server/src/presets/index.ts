import { featureDevPreset, type MissionPreset } from './feature-dev.js';

/** Mission presets available to the API/scheduler. Only feature-dev exists as of M7. */
export const PRESETS: Record<string, MissionPreset> = {
  [featureDevPreset.name]: featureDevPreset,
};

export function resolvePreset(name: string): MissionPreset | undefined {
  return PRESETS[name];
}

export function listPresets(): MissionPreset[] {
  return Object.values(PRESETS);
}
