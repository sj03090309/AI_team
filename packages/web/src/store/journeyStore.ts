import { create } from 'zustand';

/**
 * Which task's "journey" (the full story of one run: stages, live activity,
 * steering, plan approval, rollback) is open (M55). Kept apart from runStore
 * so the main list and the journey view can grow independently.
 */
interface JourneyState {
  openTaskId: string | null;
  open: (taskId: string) => void;
  close: () => void;
}

export const useJourneyStore = create<JourneyState>((set) => ({
  openTaskId: null,
  open: (taskId) => set({ openTaskId: taskId }),
  close: () => set({ openTaskId: null }),
}));
