import { create } from 'zustand';

/**
 * Small pieces of screen state that more than one part of the page has to
 * reach: the ⌘K palette can fold open 끝남, and the list's keyboard
 * handler and the nav can open the palette. Not run data — that stays in
 * runStore.
 */
interface TermUiState {
  paletteOpen: boolean;
  setPaletteOpen: (open: boolean) => void;
  /** 끝남 group unfolded. */
  doneOpen: boolean;
  setDoneOpen: (open: boolean) => void;
}

export const useTermUi = create<TermUiState>((set) => ({
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  doneOpen: false,
  setDoneOpen: (doneOpen) => set({ doneOpen }),
}));
