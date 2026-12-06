import { create } from 'zustand';
import { type DraftComment, readDrafts, reviewStorageKey, upsertDraft } from '../components/journey/reviewModel';

/**
 * The owner's line comments on a run's changed code (M56-②), per run. Kept
 * outside the journey view so closing and reopening it keeps them, and copied
 * to localStorage so a reload doesn't lose a half-written review either.
 */
interface ReviewState {
  byRun: Record<string, DraftComment[]>;
  /** Reads the run's saved comments once; later calls are no-ops. */
  hydrate: (runId: string) => void;
  save: (runId: string, draft: DraftComment) => void;
  remove: (runId: string, key: string) => void;
  /** After the comments were handed to the team. */
  clear: (runId: string) => void;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function persist(runId: string, list: DraftComment[]): void {
  const s = storage();
  if (!s) return;
  try {
    if (list.length === 0) s.removeItem(reviewStorageKey(runId));
    else s.setItem(reviewStorageKey(runId), JSON.stringify(list));
  } catch {
    // Full or blocked storage: the comments still live for this session.
  }
}

export const useReviewStore = create<ReviewState>((set, get) => {
  function update(runId: string, next: DraftComment[]) {
    set((s) => ({ byRun: { ...s.byRun, [runId]: next } }));
    persist(runId, next);
  }
  return {
    byRun: {},
    hydrate: (runId) => {
      if (get().byRun[runId]) return;
      let saved: DraftComment[] = [];
      try {
        saved = readDrafts(storage()?.getItem(reviewStorageKey(runId)) ?? null);
      } catch {
        saved = [];
      }
      set((s) => ({ byRun: { ...s.byRun, [runId]: saved } }));
    },
    // Hydrate first, so an early write can't overwrite what was saved.
    save: (runId, draft) => {
      get().hydrate(runId);
      update(runId, upsertDraft(get().byRun[runId] ?? [], draft));
    },
    remove: (runId, key) => {
      get().hydrate(runId);
      update(runId, (get().byRun[runId] ?? []).filter((c) => c.key !== key));
    },
    clear: (runId) => update(runId, []),
  };
});
