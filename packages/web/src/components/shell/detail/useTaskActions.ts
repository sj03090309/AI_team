import { useEffect, useRef, useState } from 'react';
import type { Task } from '@aiteam/shared';
import {
  acceptTask,
  cancelTask,
  mergeRunPr,
  mergeTaskLocally,
  patchTask,
  removeTask,
  retryTask,
} from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { openPage } from '../../../store/shellStore';
import { plainError } from '../../journey/journeyModel';
import { URGENT_PRIORITY } from '../../taskQueue/taskQueueModel';
import { localMergeNotice, prMergeNotice, type TaskAction } from './taskDetailModel';

/** A one-off note ("받아들였어요") says its piece, then gets out of the way. */
const NOTICE_MS = 8000;

/**
 * Every request a task's buttons make, with one busy flag and one message line
 * for all of them — consolidated from the queue's handlers, same API calls.
 * Only one request runs at a time: stopping a task while it is being retried
 * is never what was meant.
 */
export function useTaskActions(task: Task) {
  const loadTasks = useRunStore((s) => s.loadTasks);
  /** A stop was asked for a running task, but the real status has not come back yet. */
  const cancelPending = useRunStore((s) => s.cancelRequested.has(task.id));
  const [busy, setBusy] = useState<TaskAction | null>(null);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** M59-E: the 내 폴더에 반영 confirmation is open. */
  const [localOpen, setLocalOpen] = useState(false);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  async function run(action: TaskAction, work: () => Promise<string | null | void>): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      const said = await work();
      if (said) setNotice(said);
      return true;
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
      return false;
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  /** The buttons that need nothing but the task itself. */
  function perform(action: TaskAction): Promise<boolean> {
    switch (action) {
      case 'cancel':
        return run(action, async () => {
          await cancelTask(task.id);
          await loadTasks();
        });
      case 'retry':
        return run(action, async () => {
          await retryTask(task.id);
          await loadTasks();
        });
      case 'accept':
        return run(action, async () => {
          const r = await acceptTask(task.id);
          await loadTasks();
          // A failed push does not undo the accept; it is told apart from a failed accept.
          if (r.publishError) throw new Error(r.publishError);
          return r.prUrl
            ? '받아들였어요. GitHub에 확인용 변경(PR)도 올려뒀어요. “이대로 반영하기”로 합칠 수 있어요.'
            : '받아들였어요. 이 일은 끝난 걸로 표시했어요.';
        });
      case 'merge':
        return run(action, async () => {
          if (!task.runId) throw new Error('반영할 변경을 찾지 못했어요. 목록을 새로 불러온 뒤 다시 눌러 주세요.');
          const { localSync } = await mergeRunPr(task.runId);
          // Read the real state back instead of faking it here: the server records the merge.
          await loadTasks();
          return prMergeNotice(localSync);
        });
      case 'mergeLocal':
        // Never straight away: the dialog says which folder, branch and files first.
        setError(null);
        setNotice(null);
        setLocalOpen(true);
        return Promise.resolve(true);
      case 'bump':
        return run(action, async () => {
          await patchTask(task.id, { priority: URGENT_PRIORITY });
          await loadTasks();
          return '다른 일보다 먼저 하도록 옮겼어요.';
        });
      case 'removeFromList':
        return run(action, async () => {
          await removeTask(task.id);
          // The task is gone, so there is nothing left to show here.
          openPage('new');
          await loadTasks();
        });
      case 'edit':
      case 'deleteWorkspace':
        // Both open something of their own first; the pane handles them.
        return Promise.resolve(false);
    }
  }

  /**
   * The dialog's 반영하기. A refusal (unsaved changes, a conflict that was
   * undone) comes back to the dialog, which lists the files; only success
   * closes it and says so under the header.
   */
  async function landLocally(): Promise<Error | null> {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy('mergeLocal');
    setError(null);
    setNotice(null);
    try {
      const result = await mergeTaskLocally(task.id);
      setLocalOpen(false);
      setNotice(localMergeNotice(result));
      await loadTasks().catch(() => undefined);
      return null;
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  /** "요청 고치기" — only accepted by the server while the task has not started. */
  function saveEdit(prompt: string): Promise<boolean> {
    const text = prompt.trim();
    if (!text) return Promise.resolve(false);
    return run('edit', async () => {
      await patchTask(task.id, { prompt: text });
      await loadTasks();
      return '요청을 고쳤어요.';
    });
  }

  function clearMessages() {
    setError(null);
    setNotice(null);
  }

  return {
    busy,
    cancelPending,
    error,
    notice,
    perform,
    saveEdit,
    clearMessages,
    localOpen,
    closeLocal: () => setLocalOpen(false),
    landLocally,
  };
}

export type TaskActionsController = ReturnType<typeof useTaskActions>;
