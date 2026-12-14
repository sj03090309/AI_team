import type { CSSProperties } from 'react';
import { ActionButton } from './ActionButton';
import type { BannerKind, PrInfo } from './taskDetailModel';
import { outcomeText, type PlanDecision } from './usePlanDecision';
import { REVIEW_TITLE } from './verificationModel';
import type { TaskActionsController } from './useTaskActions';

/** The warm card's second button: quiet, but on the card's own warm line. */
const WARM_GHOST: CSSProperties = { borderColor: 'var(--warn-line)', color: 'var(--warn-text)' };

/**
 * The one "내 차례" card — the thing this task is waiting for the owner to
 * decide. At most one is shown, and the header does not repeat the button the
 * card already carries. Its words are the whole message; the warm colour only
 * makes it easy to find.
 */
export function AttentionCard({
  kind,
  reason,
  pr,
  local = false,
  ctl,
  decision,
  planReady,
  onShowCode,
  onWriteFeedback,
}: {
  kind: BannerKind;
  /** Why it stopped, already in plain Korean; may be empty. */
  reason: string;
  pr: PrInfo | null;
  /** M59-E: a 'merge' with no PR — the result goes straight into the owner's folder. */
  local?: boolean;
  ctl: TaskActionsController;
  decision: PlanDecision;
  /** False while the plan is still being fetched — approving unseen is not offered. */
  planReady: boolean;
  onShowCode: () => void;
  onWriteFeedback: () => void;
}) {
  return (
    <section
      className="flex flex-col gap-3 p-5"
      style={{
        borderRadius: 'var(--r-lg)',
        background: 'var(--warn-surface)',
        border: '1px solid var(--warn-line)',
        color: 'var(--warn-text)',
      }}
      aria-label="내 차례"
    >
      <div className="flex flex-col gap-1">
        <p className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: 'var(--warn)' }}>
          <span aria-hidden="true" className="font-bold">
            !
          </span>
          내 차례
        </p>
        <h2 className="text-[17px] font-bold leading-snug" style={{ color: 'var(--warn-text)' }}>
          {kind === 'merge' && local ? LOCAL_TITLE : TITLE[kind]}
        </h2>
        {(kind === 'failed' || kind === 'review') && reason && (
          <p className="line-clamp-4 max-w-[960px] break-words text-[14px] font-medium leading-relaxed" title={reason}>
            {reason}
          </p>
        )}
        <p className="max-w-[960px] break-words text-[14px] leading-relaxed">
          {kind === 'merge' && local ? LOCAL_GUIDANCE : GUIDANCE[kind]}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {kind === 'plan' && (
          <>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void decision.approve()}
              disabled={decision.locked || !planReady}
              title={planReady ? undefined : '계획을 불러오는 중이에요'}
            >
              {decision.busy === 'approve' ? '보내는 중…' : '승인하고 진행'}
            </button>
            <button
              type="button"
              className="btn-ghost min-h-[40px]"
              style={WARM_GHOST}
              onClick={onWriteFeedback}
              disabled={decision.locked}
            >
              고칠 점 적기
            </button>
          </>
        )}

        {kind === 'failed' && <ActionButton action="retry" ctl={ctl} look="primary" />}

        {kind === 'review' && (
          <>
            <button type="button" className="btn-ghost min-h-[40px]" style={WARM_GHOST} onClick={onShowCode}>
              바뀐 코드 보기
            </button>
            <ActionButton action="accept" ctl={ctl} look="primary" />
          </>
        )}

        {kind === 'merge' && local && (
          <>
            <button type="button" className="btn-ghost min-h-[40px]" style={WARM_GHOST} onClick={onShowCode}>
              바뀐 코드 보기
            </button>
            <ActionButton action="mergeLocal" ctl={ctl} look="primary" />
          </>
        )}

        {kind === 'merge' && !local && (
          <>
            {pr?.url && (
              <a
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn-ghost min-h-[40px]"
                style={WARM_GHOST}
              >
                바뀐 내용 보기
                <span aria-hidden="true">↗</span>
                <span className="sr-only">(새 창에서 열려요)</span>
              </a>
            )}
            <ActionButton action="merge" ctl={ctl} look="primary" />
          </>
        )}
      </div>

      <div aria-live="polite" className="empty:hidden">
        {kind === 'plan' && decision.error && (
          <p className="break-words text-[14px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
            <span aria-hidden="true" className="mr-2 font-bold">
              ✕
            </span>
            {decision.error}
          </p>
        )}
        {kind === 'plan' && decision.outcome && (
          <p className="anim-rise break-words text-[14px] leading-relaxed" style={{ color: 'var(--ok)' }} role="status">
            <span aria-hidden="true" className="mr-2 font-bold">
              ✓
            </span>
            {outcomeText(decision.outcome.kind)}
          </p>
        )}
      </div>
    </section>
  );
}

const TITLE: Record<BannerKind, string> = {
  plan: '계획이 준비됐어요',
  failed: '멈췄어요',
  review: REVIEW_TITLE,
  merge: '확인용 변경이 올라가 있어요',
};

/** M59-E: finished in a separate workspace, and there is no PR — the folder is still as it was. */
const LOCAL_TITLE = '내 폴더에 반영할 차례예요';
const LOCAL_GUIDANCE =
  '따로 작업 공간에서 끝냈어요. 아직 내 폴더에는 안 들어갔어요. 바뀐 코드를 보고 괜찮으면 ‘내 폴더에 반영’을 누르세요. 누르면 어느 폴더·가지에 어떤 파일이 들어가는지 먼저 보여 줘요.';

const GUIDANCE: Record<BannerKind, string> = {
  plan: '기획자가 만들 내용을 정리했어요. 아직 코드는 한 줄도 쓰지 않았어요. 괜찮으면 승인하고, 아니면 고칠 점을 적어서 계획부터 다시 세우게 하세요.',
  failed: '멈춘 곳부터 이어서 해요. 이미 끝난 단계는 건너뛰어요.',
  review: '괜찮으면 받아들이고, 아니면 코드에 코멘트를 남겨 다시 시키거나 다시 시도하세요.',
  merge: '이대로 반영하면 일이 끝나요. 먼저 바뀐 내용을 눌러서 확인해 볼 수 있어요.',
};
