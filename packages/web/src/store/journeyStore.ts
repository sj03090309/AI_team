import { create } from 'zustand';
import type { ActivityEntry, SteerConsumedEvent } from '@aiteam/shared';
import { appendActivity } from '../components/journey/journeyModel';

/**
 * Which task's "journey" (the full story of one run: stages, live activity,
 * steering, plan approval, rollback) is open (M55). Kept apart from runStore
 * so the main list and the journey view can grow independently.
 *
 * runStore forwards the WebSocket events the view cares about into the actions
 * below. This file must not import runStore back — that would be a cycle.
 */
interface JourneyState {
  openTaskId: string | null;
  open: (taskId: string) => void;
  close: () => void;

  /**
   * The run whose live feed is being kept. The socket carries every run's
   * activity; only the one on screen is worth holding on to, so everything
   * else is dropped on arrival instead of piling up all night.
   */
  watchedRunId: string | null;
  /** Called by the view when its run is known (or changes); resets the live feed for a new run. */
  watchRun: (runId: string | null) => void;
  /** Live activity per run — in practice only the watched run has an entry. */
  activityByRun: Record<string, ActivityEntry[]>;
  /** Steer notes handed to a stage while the view was open: note id → stage. Only for the watched run. */
  steerConsumed: Record<number, string>;
  /** M59: of those, the ones that went straight into a Claude stage already working. */
  steerLive: Record<number, true>;
  /** Bumped when stages or the task row may have changed; sections refetch on it. */
  refreshTick: number;

  pushActivity: (entry: ActivityEntry) => void;
  markSteerConsumed: (event: SteerConsumedEvent) => void;
  bump: () => void;
}

const EMPTY_FEED = { activityByRun: {}, steerConsumed: {}, steerLive: {} } as const;

export const useJourneyStore = create<JourneyState>((set, get) => ({
  openTaskId: null,
  open: (taskId) => set({ openTaskId: taskId }),
  close: () => set({ openTaskId: null, watchedRunId: null, ...EMPTY_FEED }),

  watchedRunId: null,
  watchRun: (runId) => {
    if (get().watchedRunId === runId) return;
    set({ watchedRunId: runId, ...EMPTY_FEED });
  },
  activityByRun: {},
  steerConsumed: {},
  steerLive: {},
  refreshTick: 0,

  pushActivity: (entry) => {
    const { watchedRunId, activityByRun } = get();
    if (entry.runId !== watchedRunId) return;
    const before = activityByRun[entry.runId] ?? [];
    const after = appendActivity(before, entry);
    if (after === before) return;
    set({ activityByRun: { [entry.runId]: after } });
  },

  markSteerConsumed: (event) => {
    if (event.runId !== get().watchedRunId) return;
    set((s) => ({
      steerConsumed: { ...s.steerConsumed, [event.noteId]: event.stage },
      ...(event.live ? { steerLive: { ...s.steerLive, [event.noteId]: true as const } } : {}),
      refreshTick: s.refreshTick + 1,
    }));
  },

  bump: () => set((s) => ({ refreshTick: s.refreshTick + 1 })),
}));
