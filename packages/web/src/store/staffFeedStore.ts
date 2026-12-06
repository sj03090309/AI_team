import { create } from 'zustand';
import type { ActivityEntry } from '@aiteam/shared';

/**
 * The newest thing each run's agent touched (M58), for the 직원 현황 column.
 * The journey store keeps a full feed for the one task on screen only; this
 * keeps one line per run for every run, so the team column can say what each
 * teammate is doing without opening anything.
 */
interface StaffFeedState {
  latestByRun: Record<string, ActivityEntry>;
  push: (entry: ActivityEntry) => void;
  forget: (runId: string) => void;
  /** Drops several runs in one update, so a sweep is one render, not one per run. */
  forgetMany: (runIds: readonly string[]) => void;
}

/** The stage name the server's test gate logs its runs under. */
export const TEST_GATE_STAGE = 'test-gate';

export const useStaffFeed = create<StaffFeedState>((set, get) => ({
  latestByRun: {},
  push: (entry) => {
    // The server's own test run (M59 test gate) is logged under a teammate's
    // role, but nobody on the team did it: a solo task would otherwise end up
    // "방금 끝냄" under 테스트 담당. The task's own feed still shows the line.
    if (entry.stage === TEST_GATE_STAGE) return;
    const prev = get().latestByRun[entry.runId];
    if (prev && prev.id >= entry.id) return;
    set({ latestByRun: { ...get().latestByRun, [entry.runId]: entry } });
  },
  forget: (runId) => {
    if (!(runId in get().latestByRun)) return;
    const next = { ...get().latestByRun };
    delete next[runId];
    set({ latestByRun: next });
  },
  forgetMany: (runIds) => {
    const known = runIds.filter((id) => id in get().latestByRun);
    if (known.length === 0) return;
    const next = { ...get().latestByRun };
    for (const id of known) delete next[id];
    set({ latestByRun: next });
  },
}));
