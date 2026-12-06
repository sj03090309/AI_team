import { useRef, useState } from 'react';
import type { Task } from '@aiteam/shared';
import { createFollowUp } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { openTask } from '../../../store/shellStore';
import { plainError } from '../../journey/journeyModel';
import { canFollowUp } from '../../taskQueue/taskQueueModel';

/**
 * "이어서 시키기": a new task that builds on this finished one's result. Only
 * the newest finished task of a folder can be built on — older ones describe
 * files that have since changed — and the server checks it again. On success
 * the new task opens, since that is the one to watch now.
 */
export function useFollowUp(task: Task) {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  /** True when the follow-up was queued (the box can clear itself). */
  async function send(text: string): Promise<boolean> {
    const prompt = text.trim();
    if (inFlight.current || !prompt) return false;
    if (!canFollowUp(useRunStore.getState().tasks, task.id)) {
      setError('이 폴더에 더 최근 작업이 있어요. 가장 최근 작업에서 이어서 시켜 주세요.');
      return false;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await createFollowUp(task.id, prompt);
      // Wait for the list to know the new task, or the pane would open onto "찾지 못했어요".
      await useRunStore.getState().loadTasks();
      openTask(created.id);
      return true;
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return { busy, error, send };
}
