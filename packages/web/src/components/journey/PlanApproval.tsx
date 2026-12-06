import { useState } from 'react';
import type { Artifact, Task } from '@aiteam/shared';
import { approvePlan, revisePlan } from '../../api/client';
import { useRunStore } from '../../store/runStore';
import { Markdown } from '../Markdown';
import { artifactSummary, pickPlanArtifact, plainError } from './journeyModel';
import type { Load } from './useLoad';

/** What was sent, and which plan it was about — a new plan reopens the decision. */
type Outcome = { kind: 'approved' | 'revising'; planId: string | null } | null;

/**
 * Shown while a task waits for the owner to OK the planner's plan before any
 * code is written. Two ways out: carry on as planned (with an optional word
 * for the team), or send it back with what to change.
 */
export function PlanApproval({
  task,
  artifacts,
  reloadArtifacts,
}: {
  task: Task;
  artifacts: Load<Artifact[]>;
  reloadArtifacts: () => void;
}) {
  const [note, setNote] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<'approve' | 'revise' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Outcome>(null);

  const plan = artifacts.status === 'ready' ? pickPlanArtifact(artifacts.data) : undefined;
  const text = plan ? artifactSummary(plan).trim() : '';
  // After a successful send the buttons stay locked until the task row itself
  // moves on — or, after "고쳐서 다시 계획", until the revised plan arrives —
  // so a second click can't send the same decision twice.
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

  return (
    <section
      className="panel"
      style={{ borderColor: 'color-mix(in srgb, var(--warn) 55%, transparent)' }}
      aria-labelledby="journey-plan-title"
    >
      <div className="panel-head">
        <h3 id="journey-plan-title" className="h-title flex items-center gap-2">
          <span aria-hidden="true" style={{ color: 'var(--warn)' }}>
            !
          </span>
          계획을 확인해 주세요
        </h3>
        <span className="text-[12.5px]" style={{ color: 'var(--warn)' }}>
          승인할 때까지 멈춰 있어요
        </span>
      </div>

      <div className="px-4 pt-3">
        <p className="text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
          기획자가 만들 내용을 정리했어요. 아직 코드는 한 줄도 쓰지 않았어요. 괜찮으면 승인하고, 아니면 고칠 점을 적어서
          계획부터 다시 세우게 하세요.
        </p>

        <div
          className="mt-3 max-h-[360px] overflow-y-auto break-words p-3 text-[13.5px] leading-relaxed"
          style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'var(--surface-2)', color: 'var(--text-2)' }}
          tabIndex={0}
          role="region"
          aria-label="기획자가 정리한 계획"
        >
          {artifacts.status === 'loading' ? (
            <div className="space-y-2" aria-busy="true">
              <div className="skeleton h-4 w-2/3" />
              <div className="skeleton h-4" />
              <div className="skeleton h-4 w-5/6" />
            </div>
          ) : artifacts.status === 'error' ? (
            <div>
              <p style={{ color: 'var(--danger)' }}>계획서를 불러오지 못했어요. 다시 불러온 뒤에 결정해 주세요.</p>
              <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reloadArtifacts}>
                다시 불러오기
              </button>
            </div>
          ) : text ? (
            <Markdown text={text} />
          ) : (
            <p style={{ color: 'var(--text-3)' }}>
              기획자의 계획서가 아직 보이지 않아요. 잠시 뒤에도 비어 있으면 승인하지 말고 계획을 다시 세우게 해 주세요.
            </p>
          )}
        </div>
      </div>

      <div className="grid gap-4 px-4 py-4 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2">
          <label className="h-label" htmlFor="journey-plan-note">
            팀에 덧붙일 말 <span style={{ color: 'var(--text-3)' }}>(없어도 돼요)</span>
          </label>
          <textarea
            id="journey-plan-note"
            className="field min-h-[72px] resize-y"
            placeholder="예) 로그인은 이번에 빼 주세요."
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={locked}
          />
          <button
            type="button"
            className="btn-primary self-start"
            onClick={() => void send('approve')}
            disabled={locked || artifacts.status === 'loading'}
            title={artifacts.status === 'loading' ? '계획을 불러오는 중이에요' : undefined}
          >
            {busy === 'approve' ? '보내는 중…' : '승인하고 진행'}
          </button>
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          <label className="h-label" htmlFor="journey-plan-feedback">
            어디를 고치면 좋을까요?
          </label>
          <textarea
            id="journey-plan-feedback"
            className="field min-h-[72px] resize-y"
            placeholder="예) 결제 기능은 너무 커요. 장바구니까지만 계획해 주세요."
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            disabled={locked}
          />
          <button
            type="button"
            className="btn-ghost min-h-[40px] self-start"
            onClick={() => void send('revise')}
            disabled={locked || !feedback.trim()}
            title={!feedback.trim() ? '고칠 점을 먼저 적어 주세요' : undefined}
          >
            {busy === 'revise' ? '보내는 중…' : '고쳐서 다시 계획'}
          </button>
        </div>
      </div>

      <div aria-live="polite">
        {error && (
          <p
            className="break-words px-4 pb-4 text-[13px] leading-relaxed"
            style={{ color: 'var(--danger)' }}
            role="alert"
          >
            <span aria-hidden="true" className="mr-2 font-bold">
              ✕
            </span>
            {error}
          </p>
        )}
        {outcome && (
          <p className="anim-rise break-words px-4 pb-4 text-[13px] leading-relaxed" style={{ color: 'var(--ok)' }} role="status">
            <span aria-hidden="true" className="mr-2 font-bold">
              ✓
            </span>
            {outcome.kind === 'approved'
              ? '승인했어요. 곧 다음 단계가 시작돼요.'
              : '고칠 점을 전달했어요. 기획자가 계획을 다시 세우면 이 자리에 새 계획이 올라와요.'}
          </p>
        )}
      </div>
    </section>
  );
}
