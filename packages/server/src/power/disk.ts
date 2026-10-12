import { statfsSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * Free space on the disk the projects live on (M50).
 *
 * A full disk mid-run is the worst kind of failure for an unattended tool:
 * `npm install` dies half-way, `git commit` fails after the work is done, and
 * SQLite starts refusing writes — all at 3am, with the cause nowhere in the
 * task's own error. Checking before each new task turns that into one plain
 * sentence on the dashboard. (Found on a real machine with 1.3GB left.)
 */

/** Below this, no new task starts. AITEAM_MIN_FREE_MB overrides. */
export function minFreeMb(): number {
  const n = Number(process.env.AITEAM_MIN_FREE_MB ?? '512');
  return Number.isFinite(n) && n >= 0 ? n : 512;
}

/** Free megabytes on the home volume, or null when the OS won't say. */
export function freeMb(path = homedir()): number | null {
  try {
    const s = statfsSync(path);
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / (1024 * 1024));
  } catch {
    return null;
  }
}

export interface DiskState {
  freeMb: number | null;
  /** True when new tasks are being held back for lack of space. */
  low: boolean;
}

export function diskState(free: number | null = freeMb()): DiskState {
  return { freeMb: free, low: free != null && free < minFreeMb() };
}
