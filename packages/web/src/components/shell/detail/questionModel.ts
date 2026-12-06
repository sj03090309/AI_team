import type { OwnerQuestion } from '@aiteam/shared';
import { roleKo } from '../../../agents';
import { clock } from '../../../quotaWindow';

/*
 * M59 질문 카드: the words around a teammate's question — who asks, how long
 * they still wait, what happens with no answer, and how the run's questions
 * read back once settled. Pure, so the sentences can be pinned by tests.
 */

/** "서버 담당의 질문" */
export function askerLabel(role: string): string {
  return `${roleKo(role)}의 질문`;
}

/** "4분 05초 남음" / "12초 남음" — how long the teammate still waits. Empty when the deadline is unreadable. */
export function remainingLabel(deadlineAt: string, now: number): string {
  const ms = Date.parse(deadlineAt) - now;
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return '곧 기본값으로 진행해요';
  const total = Math.ceil(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}분 ${String(seconds).padStart(2, '0')}초 남음` : `${seconds}초 남음`;
}

/** What happens if nobody answers: "답이 없으면 14:32에 「최신순」 그대로 진행해요". */
export function fallbackLine(question: Pick<OwnerQuestion, 'defaultAnswer' | 'deadlineAt'>): string {
  const at = Number.isNaN(Date.parse(question.deadlineAt)) ? '' : `${clock(question.deadlineAt)}에 `;
  return `답이 없으면 ${at}「${question.defaultAnswer}」 그대로 진행해요`;
}

export interface SettledQuestion {
  id: string;
  /** "서버 담당" */
  who: string;
  question: string;
  answer: string;
  /** The owner said it, or the team went on with its own default (가정). */
  kind: 'answered' | 'assumed';
  /** "사장님 답" / "가정 · 답이 없어서 팀이 정했어요" */
  label: string;
}

/**
 * What the team asked in this run and what it went with, oldest first —
 * the decisions behind the code. Withdrawn questions (the stage stopped while
 * it waited) decided nothing and are left out; open ones are the card's.
 */
export function settledQuestions(questions: readonly OwnerQuestion[]): SettledQuestion[] {
  const out: SettledQuestion[] = [];
  for (const q of questions) {
    if (q.status !== 'answered' && q.status !== 'assumed') continue;
    out.push({
      id: q.id,
      who: roleKo(q.role),
      question: q.question,
      answer: q.answer ?? q.defaultAnswer,
      kind: q.status,
      label: q.status === 'answered' ? '사장님 답' : '가정 · 답이 없어서 팀이 정했어요',
    });
  }
  return out;
}
