import { create } from 'zustand';
import type { GroupKey } from '../components/taskQueue/queueGroups';
import { useJourneyStore } from './journeyStore';

/**
 * What the main pane shows when it is not one task (M58). 'new' is the
 * composer; the rest are the pages that used to open under the 더 보기 line.
 */
export type ShellPage =
  | 'new'
  | 'schedules'
  | 'backlog'
  | 'lessons'
  | 'study'
  | 'achievements'
  | 'office'
  | 'phone';

/** The pages the ⌘K palette can open, with their names as the nav shows them. */
export const SHELL_PAGES: readonly { key: Exclude<ShellPage, 'new'>; label: string }[] = [
  { key: 'schedules', label: '예약' },
  { key: 'backlog', label: '할 일 제안' },
  { key: 'lessons', label: '팀이 배운 것' },
  { key: 'study', label: '요즘 흐름 공부' },
  { key: 'achievements', label: '성과' },
  { key: 'office', label: '사무실' },
  { key: 'phone', label: '휴대폰 알림' },
];

/** Which tasks the list shows: every group, or only one. */
export type StatusFilter = 'all' | GroupKey;

interface ShellState {
  /** Set while a page (not a task) fills the main pane. */
  page: ShellPage | null;
  statusFilter: StatusFilter;
  setStatusFilter: (filter: StatusFilter) => void;
  /** The team & assistant drawer, on screens too narrow for its own column. */
  sideOpen: boolean;
  setSideOpen: (open: boolean) => void;
}

export const useShell = create<ShellState>((set) => ({
  page: null,
  statusFilter: 'all',
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  sideOpen: false,
  setSideOpen: (sideOpen) => set({ sideOpen }),
}));

/**
 * Shows one task in the main pane. The selected task *is* the journey
 * store's open task, so the live feed it watches follows the selection.
 */
export function openTask(taskId: string): void {
  useShell.setState({ page: null });
  useJourneyStore.getState().open(taskId);
}

/** Shows a page in the main pane in place of a task. */
export function openPage(page: ShellPage): void {
  useJourneyStore.getState().close();
  useShell.setState({ page });
}
