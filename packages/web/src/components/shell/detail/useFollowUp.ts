import { useRef, useState } from 'react';
import type { PrecheckWarning, Task } from '@aiteam/shared';
import { createFollowUp, precheckTask } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { openTask } from '../../../store/shellStore';
import { plainError } from '../../journey/journeyModel';
import { canFollowUp } from '../../taskQueue/taskQueueModel';
import type { SendExtras } from './ReplyBar';

/** The reply box's one line when the team can't do part of a follow-up (M59). */
export function followUpWarning(warnings: readonly PrecheckWarning[]): string {
  return `이건 팀이 못 해요: ${warnings.map((w) => w.message).join(' ')} 그래도 맡기려면 한 번 더 보내 주세요.`;
}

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
  /** The text whose warnings were already shown — sending it again means "그래도 맡길게요". */
  const askedAbout = useRef<string | null>(null);

  /** True when the follow-up was queued (the box can clear itself). */
  async function send(text: string, extras: SendExtras = {}): Promise<boolean> {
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
      // Submit-time check (M59), on the new words only: if the team can't do
      // part of it, say so and let a second press with the same text go ahead.
      // A failed check never holds the follow-up back.
      if (askedAbout.current !== prompt) {
        const check = await precheckTask({ prompt, engine: task.engine, workspacePath: task.workspacePath }).catch(
          () => null,
        );
        if (check && check.warnings.length > 0) {
          askedAbout.current = prompt;
          setError(followUpWarning(check.warnings));
          return false;
        }
      }
      const created = await createFollowUp(task.id, prompt, {
        images: extras.images,
        inheritImages: extras.inheritImages,
      });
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
