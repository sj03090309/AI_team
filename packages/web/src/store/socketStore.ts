import { create } from 'zustand';

/**
 * Whether the live socket is open right now (M60). While it is, messages are
 * not being lost, so timers that exist only to catch a missed message can
 * stand down; the moment it drops they are needed again.
 */
export const useSocketStore = create<{ connected: boolean }>(() => ({ connected: false }));
