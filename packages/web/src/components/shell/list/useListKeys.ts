import { useEffect, useRef, type RefObject } from 'react';
import { useJourneyStore } from '../../../store/journeyStore';
import { openPage, openTask } from '../../../store/shellStore';
import { useFolderSettings } from '../../term/FolderSettingsDialog';
import { useTermUi } from '../../term/termUiStore';
import { moveSelection } from '../../taskQueue/taskQueueModel';
import { shortcutOf } from './listModel';

/** Hands the keyboard to the main column: it is not a form control, so it needs a tab stop to hold focus. */
function focusMain(): void {
  const main = document.getElementById('main');
  if (!main) return;
  if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
  main.focus({ preventScroll: true });
}

/** A modal (palette, folder settings, anything marked aria-modal) owns the keyboard while it is open. */
function modalOpen(): boolean {
  return (
    useTermUi.getState().paletteOpen ||
    useFolderSettings.getState().path !== null ||
    document.querySelector('[aria-modal="true"]') !== null
  );
}

/**
 * The list's keyboard (M54, reworked for M58): j/k and ↓/↑ walk the drawn
 * rows and open each, Enter moves into the detail, n starts a new task and /
 * jumps to the search box. The old single-row shortcuts (a, r) are gone — the
 * detail has the buttons. Ignored while typing, with a modifier held, and
 * while a dialog is open. ↓/↑ only count while focus is on the page itself or
 * in the list, so they never take over scrolling the detail.
 */
export function useListKeys(
  visibleIds: readonly string[],
  root: RefObject<HTMLElement | null>,
  searchRef: RefObject<HTMLInputElement | null>,
): void {
  // The handler is bound once; it reads the newest ids from here.
  const ids = useRef(visibleIds);
  ids.current = visibleIds;

  useEffect(() => {
    function select(dir: 1 | -1) {
      const next = moveSelection(ids.current, useJourneyStore.getState().openTaskId, dir);
      if (!next) return;
      // Focus on a card follows the selection; otherwise Enter would act on the card left behind.
      const active = document.activeElement;
      const onCard = active instanceof HTMLElement && active.dataset.taskId !== undefined && root.current?.contains(active) === true;
      openTask(next);
      if (onCard) document.getElementById(`task-card-${next}`)?.focus({ preventScroll: true });
    }

    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (modalOpen()) return;
      const action = shortcutOf(e.key, e.code);
      if (!action) return;

      const inListOrPage = !target || target === document.body || root.current?.contains(target) === true;
      switch (action) {
        case 'next':
          select(1);
          break;
        case 'prev':
          select(-1);
          break;
        case 'nextArrow':
          if (!inListOrPage) return;
          select(1);
          break;
        case 'prevArrow':
          if (!inListOrPage) return;
          select(-1);
          break;
        case 'enter': {
          // On a card Enter opens it; anywhere else a button or link keeps its own Enter.
          const card = target?.closest<HTMLElement>('[data-task-id]');
          if (card?.dataset.taskId && root.current?.contains(card)) openTask(card.dataset.taskId);
          else if (target && target !== document.body) return;
          else if (!useJourneyStore.getState().openTaskId) return;
          focusMain();
          break;
        }
        case 'new':
          openPage('new');
          break;
        case 'search': {
          const search = searchRef.current;
          if (!search) return;
          search.focus();
          search.select();
          break;
        }
      }
      e.preventDefault();
    }

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [root, searchRef]);
}
