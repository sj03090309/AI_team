import type { Task } from '@aiteam/shared';
import { roleKo, withParticle } from '../../../agents';
import type { QueueRow, RowKind, StageProgress } from '../../taskQueue/queueGroups';

/*
 * The words on a task card (M58): why it is the owner's turn, who is doing
 * what, why it waits, how it ended. Short and plain — the full why lives in
 * the task detail. Pure, so the sentences can be tested without a browser.
 */

/** The task's name for the list: its title, or its request squeezed onto one line. */
export function taskTitle(task: Pick<Task, 'title' | 'prompt'>): string {
  return (task.title || task.prompt).replace(/\s+/g, ' ').trim();
}

/** The last name of a folder path — what the owner calls the project. */
export function folderNameOf(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** One line for what the owner has to do, by the kind classifyAll gave the row. */
export function mineReason(kind: RowKind): string {
  switch (kind) {
    case 'question':
      return '팀의 질문에 답해 주세요';
    case 'plan':
      return '계획을 확인해 주세요';
    case 'review':
      return '바뀐 코드를 봐 주세요';
    case 'merge':
      return '이대로 반영할지 정해 주세요';
    case 'failed':
      return '멈췄어요 · 다시 시도할 수 있어요';
    default:
      return '확인해 주세요';
  }
}

/** What each teammate is doing while their stage runs. Stage names are the roster names (agents.ts). */
const DOING: Record<string, string> = {
  pm: '계획을 세우는 중',
  designer: '화면 모양을 정하는 중',
  backend: '기능을 만드는 중',
  frontend: '화면을 만드는 중',
  devops: '설정을 손보는 중',
  qa: '테스트하는 중',
  ceo: '마지막으로 보는 중',
  techlead: '결과를 검토하는 중',
  security: '보안을 살피는 중',
};

/**
 * "서버 담당이 기능을 만드는 중 · 5단계 중 3". Without a stage the run has
 * only just been picked up; without a progress the step count is left out
 * rather than guessed.
 */
export function runLine(stage: string | null | undefined, progress: StageProgress | null | undefined): string {
  if (!stage) return '시작하는 중';
  const who = withParticle(roleKo(stage), '이', '가');
  const what = DOING[stage] ?? '일하는 중';
  return progress ? `${who} ${what} · ${progress.m}단계 중 ${progress.n}` : `${who} ${what}`;
}

export type Segment = 'done' | 'current' | 'todo';

/**
 * One cell per stage: finished ones, the one in progress, the rest. A run whose
 * length is not known draws a single "working" cell — no bar is better than a wrong one.
 */
export function stageSegments(progress: StageProgress | null | undefined): Segment[] {
  if (!progress || progress.m < 1) return ['current'];
  const cells: Segment[] = [];
  for (let i = 1; i <= progress.m; i++) cells.push(i < progress.n ? 'done' : i === progress.n ? 'current' : 'todo');
  return cells;
}

export interface WaitInfo {
  /** Right end of the one line: where it will run, or that it was scheduled. */
  side: string | null;
  /** A second line, only for rows that wait on something other than their turn. */
  sub: { text: string; tone: 'warn' | 'muted' } | null;
}

/** What a waiting row says beyond its title. `scheduled`: a saved 예약 put it in the queue. */
export function waitInfo(row: Pick<QueueRow, 'kind'>, scheduled: boolean, folderLabel: string): WaitInfo {
  if (row.kind === 'held') return { side: null, sub: { text: '앞 작업이 멈춰서 기다려요', tone: 'warn' } };
  if (row.kind === 'rest') return { side: null, sub: { text: '사용량이 풀리면 이어가요', tone: 'muted' } };
  return { side: scheduled ? '예약' : folderLabel, sub: null };
}

/** After "전부 다시 시도": the ones that did not go through are still in 내 차례, so say where to look. */
export function retryAllFailure(total: number, failed: number): string {
  return `${total}개 중 ${failed}개는 다시 시도하지 못했어요. 남아 있는 작업을 열어서 이유를 확인해 주세요.`;
}

/** How a finished row ended, as one word and its colour role. */
export function doneWord(kind: RowKind): { word: string; tone: 'ok' | 'danger' | 'muted' } {
  switch (kind) {
    case 'cancelled':
      return { word: '취소', tone: 'muted' };
    case 'failed':
      return { word: '실패', tone: 'danger' };
    default:
      return { word: '완료', tone: 'ok' };
  }
}
