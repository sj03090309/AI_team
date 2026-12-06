import { create } from 'zustand';

/**
 * Bumped whenever a schedule is made, changed or removed here, so the 예약
 * panel and its count on the 더 보기 line look again. (A schedule firing makes
 * a task, which the task list already reports.)
 */
export const useScheduleTick = create<{ tick: number; bump: () => void }>((set) => ({
  tick: 0,
  bump: () => set((s) => ({ tick: s.tick + 1 })),
}));
