import { useState } from 'react';
import type { Artifact, Task } from '@aiteam/shared';
import { approvePlan, revisePlan } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { plainError } from '../../journey/journeyModel';

/** What was sent, and which plan it was about — a new plan reopens the decision. */
type Outcome = { kind: 'approved' | 'revising'; planId: string | null } | null;

/**
 * The owner's answer to a plan waiting for OK: carry on as planned (with an
 * optional word for the team) or send it back with what to change. One hook so
 * the 내 차례 card and the 계획 tab are the same decision, not two.
 *
 * After a send the buttons stay locked until the task row itself moves on — or,
 * after "고쳐서 다시 계획", until the revised plan arrives — so a second click
 * cannot send the same decision twice.
 */
export function usePlanDecision(task: Task, plan: Artifact | undefined) {
  const [note, setNote] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<'approve' | 'revise' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Outcome>(null);

  const outcome = sent && sent.planId === (plan?.id ?? null) ? sent : null;
  const locked = busy !== null || outcome !== null;

  async function send(kind: 'approve' | 'revise') {
    if (locked) return;
    if (kind === 'revise' && !feedback.trim()) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'approve') {
        await approvePlan(task.id, note.trim() || undefined);
        setSent({ kind: 'approved', planId: plan?.id ?? null });
      } else {
        await revisePlan(task.id, feedback.trim());
        setSent({ kind: 'revising', planId: plan?.id ?? null });
        setFeedback('');
      }
      void useRunStore.getState().loadTasks();
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
    } finally {
      setBusy(null);
    }
  }

  return {
    note,
    setNote,
    feedback,
    setFeedback,
    busy,
    error,
    outcome,
    locked,
    approve: () => send('approve'),
    revise: () => send('revise'),
  };
}

export type PlanDecision = ReturnType<typeof usePlanDecision>;

/** What the owner is told once a decision went through. */
export function outcomeText(kind: 'approved' | 'revising'): string {
  return kind === 'approved'
    ? '승인했어요. 곧 다음 단계가 시작돼요.'
    : '고칠 점을 전달했어요. 기획자가 계획을 다시 세우면 이 자리에 새 계획이 올라와요.';
}
