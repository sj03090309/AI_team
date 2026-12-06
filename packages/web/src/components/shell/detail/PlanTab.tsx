import { useEffect, useRef } from 'react';
import type { Artifact } from '@aiteam/shared';
import { Markdown } from '../../Markdown';
import { artifactSummary, pickPlanArtifact } from '../../journey/journeyModel';
import type { Load } from '../../journey/useLoad';
import { outcomeText, type PlanDecision } from './usePlanDecision';

/**
 * 계획: what the planner wrote down before anything was built. While the task
 * waits for the owner's OK the two ways out sit under it — go ahead (with an
 * optional word for the team) or send it back with what to change. Both
 * buttons are the same decision as the 내 차례 card's, not a second one.
 */
export function PlanTab({
  artifacts,
  reloadArtifacts,
  waiting,
  decision,
  feedbackFocus,
}: {
  artifacts: Load<Artifact[]>;
  reloadArtifacts: () => void;
  /** The task is parked until the owner decides. */
  waiting: boolean;
  decision: PlanDecision;
  /** Bumped when "고칠 점 적기" is pressed: this tab then puts the cursor in the feedback box. */
  feedbackFocus: number;
}) {
  const plan = artifacts.status === 'ready' ? pickPlanArtifact(artifacts.data) : undefined;
  const text = plan ? artifactSummary(plan).trim() : '';
  const feedbackRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (feedbackFocus === 0) return;
    feedbackRef.current?.focus();
    feedbackRef.current?.scrollIntoView({ block: 'center' });
  }, [feedbackFocus]);

  return (
    <div className="flex flex-col gap-6">
      <section className="panel" aria-labelledby="detail-plan-title">
        <div className="panel-head">
          <h3 id="detail-plan-title" className="h-title">
            기획자가 정리한 계획
          </h3>
        </div>
        <div className="break-words px-4 py-4 text-[14px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
          {artifacts.status === 'loading' ? (
            <div className="space-y-2" aria-busy="true" aria-label="계획을 불러오는 중">
              <div className="skeleton h-4 w-2/3" />
              <div className="skeleton h-4" />
              <div className="skeleton h-4 w-5/6" />
            </div>
          ) : artifacts.status === 'error' ? (
            <div>
              <p style={{ color: 'var(--danger)' }} role="alert">
                계획서를 불러오지 못했어요.{waiting ? ' 다시 불러온 뒤에 결정해 주세요.' : ' 다시 불러오기를 눌러 주세요.'}
              </p>
              <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reloadArtifacts}>
                다시 불러오기
              </button>
            </div>
          ) : text ? (
            <Markdown text={text} />
          ) : (
            <p style={{ color: 'var(--text-3)' }}>
              {waiting
                ? '기획자의 계획서가 아직 보이지 않아요. 잠시 뒤에도 비어 있으면 승인하지 말고 계획을 다시 세우게 해 주세요.'
                : '아직 계획서가 없어요. 기획자가 첫 단계를 끝내면 여기에 올라와요.'}
            </p>
          )}
        </div>
      </section>

      {waiting && (
        <section className="panel" aria-labelledby="detail-decision-title">
          <div className="panel-head">
            <h3 id="detail-decision-title" className="h-title">
              어떻게 할까요?
            </h3>
            <span className="text-[13px]" style={{ color: 'var(--warn)' }}>
              결정할 때까지 멈춰 있어요
            </span>
          </div>

          <div className="grid gap-5 px-4 py-4 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-2">
              <label className="h-label" htmlFor="detail-plan-note">
                팀에 덧붙일 말 <span style={{ color: 'var(--text-3)' }}>(없어도 돼요)</span>
              </label>
              <textarea
                id="detail-plan-note"
                className="field min-h-[88px] resize-y"
                placeholder="예) 로그인은 이번에 빼 주세요."
                value={decision.note}
                onChange={(e) => decision.setNote(e.target.value)}
                disabled={decision.locked}
              />
              <button
                type="button"
                className="btn-primary self-start"
                onClick={() => void decision.approve()}
                disabled={decision.locked || artifacts.status === 'loading'}
                title={artifacts.status === 'loading' ? '계획을 불러오는 중이에요' : undefined}
              >
                {decision.busy === 'approve' ? '보내는 중…' : '승인하고 진행'}
              </button>
            </div>

            <div className="flex min-w-0 flex-col gap-2">
              <label className="h-label" htmlFor="detail-plan-feedback">
                어디를 고치면 좋을까요?
              </label>
              <textarea
                id="detail-plan-feedback"
                ref={feedbackRef}
                className="field min-h-[88px] resize-y"
                placeholder="예) 결제 기능은 너무 커요. 장바구니까지만 계획해 주세요."
                value={decision.feedback}
                onChange={(e) => decision.setFeedback(e.target.value)}
                disabled={decision.locked}
              />
              <button
                type="button"
                className="btn-ghost min-h-[40px] self-start"
                onClick={() => void decision.revise()}
                disabled={decision.locked || !decision.feedback.trim()}
                title={!decision.feedback.trim() ? '고칠 점을 먼저 적어 주세요' : undefined}
              >
                {decision.busy === 'revise' ? '보내는 중…' : '고쳐서 다시 계획'}
              </button>
            </div>
          </div>

          <div aria-live="polite" className="empty:hidden">
            {decision.error && (
              <p className="break-words px-4 pb-4 text-[14px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
                <span aria-hidden="true" className="mr-2 font-bold">
                  ✕
                </span>
                {decision.error}
              </p>
            )}
            {decision.outcome && (
              <p className="anim-rise break-words px-4 pb-4 text-[14px] leading-relaxed" style={{ color: 'var(--ok)' }} role="status">
                <span aria-hidden="true" className="mr-2 font-bold">
                  ✓
                </span>
                {outcomeText(decision.outcome.kind)}
              </p>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
