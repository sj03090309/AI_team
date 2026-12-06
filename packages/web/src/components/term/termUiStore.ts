import { create } from 'zustand';

/** The panels the "더 보기" line opens, one at a time. */
export type MorePanel = 'backlog' | 'lessons' | 'study' | 'team' | 'assistant' | 'office' | 'achievements' | 'phone' | 'schedules';

/** The 더 보기 items, in the order the footer line lists them. */
export const MORE_PANELS: readonly { key: MorePanel; label: string }[] = [
  { key: 'backlog', label: '할 일 제안' },
  { key: 'lessons', label: '팀이 배운 것' },
  { key: 'study', label: '요즘 흐름 공부' },
  { key: 'team', label: '팀 대화' },
  { key: 'assistant', label: '비서' },
  { key: 'office', label: '사무실' },
  { key: 'achievements', label: '성과' },
  { key: 'phone', label: '휴대폰 알림' },
  { key: 'schedules', label: '예약' },
];

/**
 * Small pieces of screen state that more than one part of the page has to
 * reach: the ⌘K palette can fold open 끝남 and the 더 보기 panels, and the
 * keyboard handler in the list can open the palette. Not run data — that
 * stays in runStore.
 */
interface TermUiState {
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  /** 끝남 group unfolded. */
  doneOpen: boolean;
  setDoneOpen: (open: boolean) => void;
  /** The panel open under the footer line, if any. */
  morePanel: MorePanel | null;
  setMorePanel: (panel: MorePanel | null) => void;
}

export const useTermUi = create<TermUiState>((set) => ({
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  doneOpen: false,
  setDoneOpen: (doneOpen) => set({ doneOpen }),
  morePanel: null,
  setMorePanel: (morePanel) => set({ morePanel }),
}));
