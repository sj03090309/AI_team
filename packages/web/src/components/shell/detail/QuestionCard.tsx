import { useState, type CSSProperties } from 'react';
import { QUESTION_ANSWER_MAX_CHARS, type OwnerQuestion } from '@aiteam/shared';
import { answerQuestion } from '../../../api/client';
import { useRunStore } from '../../../store/runStore';
import { useNow } from '../../../useNow';
import { plainError } from '../../journey/journeyModel';
import type { Load } from '../../journey/useLoad';
import { askerLabel, fallbackLine, remainingLabel, settledQuestions } from './questionModel';

/** The warm card's second button: quiet, but on the card's own warm line (same as AttentionCard). */
const WARM_GHOST: CSSProperties = { borderColor: 'var(--warn-line)', color: 'var(--warn-text)' };

/**
 * M59 질문 카드: a teammate stopped to ask the owner one thing. Same warm "내
 * 차례" look as the other cards. One click on a choice answers; or type an
 * answer of your own. With no answer by the deadline the team goes on with its
 * default — the card says when, and what that default is.
 */
export function QuestionCard({ question }: { question: OwnerQuestion }) {
  const now = useNow(1000);
  const dropQuestion = useRunStore((s) => s.dropQuestion);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputId = `question-answer-${question.id}`;

  async function send(answer: string) {
    const body = answer.trim();
    if (!body || sending) return;
    setSending(body);
    setError(null);
    try {
      await answerQuestion(question.id, body);
      // The card goes as soon as the teammate has it; the socket event says the same a moment later.
      dropQuestion(question.id);
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
    } finally {
      setSending(null);
    }
  }

  return (
    <section
      className="flex flex-col gap-3 p-5"
      style={{
        borderRadius: 'var(--r-lg)',
        background: 'var(--warn-surface)',
        border: '1px solid var(--warn-line)',
        color: 'var(--warn-text)',
      }}
      aria-label={`내 차례 — ${askerLabel(question.role)}`}
    >
      <div className="flex flex-col gap-1">
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] font-semibold" style={{ color: 'var(--warn)' }}>
          <span className="flex items-center gap-2">
            <span aria-hidden="true" className="font-bold">
              ?
            </span>
            내 차례 · {askerLabel(question.role)}
          </span>
          <span className="nums font-normal">{remainingLabel(question.deadlineAt, now)}</span>
        </p>
        <h2 className="max-w-[960px] whitespace-pre-line break-words text-[17px] font-bold leading-snug" style={{ color: 'var(--warn-text)' }}>
          {question.question}
        </h2>
        {question.why && <p className="max-w-[960px] break-words text-[14px] leading-relaxed">{question.why}</p>}
        <p className="max-w-[960px] break-words text-[14px] leading-relaxed">{fallbackLine(question)}</p>
      </div>

      {question.options.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="고를 수 있는 답">
          {question.options.map((option) => {
            const isDefault = option === question.defaultAnswer;
            return (
              <button
                key={option}
                type="button"
                className={isDefault ? 'btn-primary' : 'btn-ghost min-h-[40px]'}
                style={isDefault ? undefined : WARM_GHOST}
                onClick={() => void send(option)}
                disabled={sending !== null}
              >
                {sending === option ? '보내는 중…' : option}
                {isDefault && sending !== option && <span className="font-normal"> (팀 추천)</span>}
              </button>
            );
          })}
        </div>
      )}

      <form
        className="flex max-w-[960px] items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <label htmlFor={inputId} className="sr-only">
          직접 적어서 답하기
        </label>
        <input
          id={inputId}
          className="field min-h-[40px] min-w-0 flex-1"
          placeholder={question.options.length > 0 ? '직접 적어서 답하기' : '답을 적어 주세요'}
          value={draft}
          maxLength={QUESTION_ANSWER_MAX_CHARS}
          onChange={(e) => setDraft(e.target.value)}
          disabled={sending !== null}
        />
        <button
          type="submit"
          className={question.options.length > 0 ? 'btn-ghost min-h-[40px] shrink-0' : 'btn-primary shrink-0'}
          style={question.options.length > 0 ? WARM_GHOST : undefined}
          disabled={sending !== null || draft.trim().length === 0}
        >
          {sending !== null && sending === draft.trim() ? '보내는 중…' : '답하기'}
        </button>
      </form>

      <div aria-live="polite" className="empty:hidden">
        {error && (
          <p className="break-words text-[14px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
            <span aria-hidden="true" className="mr-2 font-bold">
              ✕
            </span>
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * What the team asked during this run and what it went with — the owner's
 * answers and the assumptions (가정) it made when nobody answered. Lives in
 * the 바뀐 코드 tab: these are the decisions behind the lines below it.
 */
export function RunQuestions({ load }: { load: Load<OwnerQuestion[]> }) {
  if (load.status !== 'ready') return null;
  const settled = settledQuestions(load.data);
  if (settled.length === 0) return null;
  const assumed = settled.filter((q) => q.kind === 'assumed').length;

  return (
    <section className="panel px-4 py-4" aria-labelledby="detail-questions-title">
      <h3 id="detail-questions-title" className="text-[14px] font-semibold" style={{ color: 'var(--text-1)' }}>
        팀이 물어본 것
        {assumed > 0 && (
          <span className="ml-2 text-[13px] font-normal" style={{ color: 'var(--warn)' }}>
            가정 {assumed}개
          </span>
        )}
      </h3>
      <ul className="mt-3 flex flex-col gap-3">
        {settled.map((q) => (
          <li key={q.id} className="flex flex-col gap-1 text-[14px] leading-relaxed">
            <p className="break-words" style={{ color: 'var(--text-2)' }}>
              <span style={{ color: 'var(--text-3)' }}>{q.who} · </span>
              {q.question}
            </p>
            <p className="break-words" style={{ color: 'var(--text-1)' }}>
              <span className="mr-2 text-[13px]" style={{ color: q.kind === 'assumed' ? 'var(--warn)' : 'var(--ok)' }}>
                {q.label}
              </span>
              「{q.answer}」
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
