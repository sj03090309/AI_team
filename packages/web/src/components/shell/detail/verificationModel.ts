import type { RunVerification, Task, VerificationItemStatus } from '@aiteam/shared';

/*
 * M62 검증 기록, as the task pane shows it: what was checked before the task
 * was called done, and how loudly to say so. Kept out of the component so the
 * wording and the tone can be tested without a browser.
 */

/** The 내 차례 card's title on a 봐주세요 task — it is not finished, so it must not read as 다 됐어요. */
export const REVIEW_TITLE = '확인이 필요해요. 바뀐 코드를 봐 주세요';

/** Only a task whose team has stopped with a result has a record to show. */
export function hasVerification(status: Task['status']): boolean {
  return status === 'completed' || status === 'needs-review';
}

/** ok: nothing to look at · caution: 주의 · attention: 확인 필요. */
export type VerificationTone = 'ok' | 'caution' | 'attention';

export type VerificationItemTone = 'ok' | 'warn' | 'danger' | 'muted';

export interface VerificationItemView {
  glyph: string;
  /** The status in a word, for screen readers — the glyph alone says nothing there. */
  word: string;
  tone: VerificationItemTone;
  text: string;
}

export interface VerificationView {
  tone: VerificationTone;
  glyph: string;
  label: string;
  headline: string;
  items: VerificationItemView[];
}

const ITEM: Record<VerificationItemStatus, Omit<VerificationItemView, 'text'>> = {
  ok: { glyph: '✓', word: '괜찮음', tone: 'ok' },
  warn: { glyph: '!', word: '주의', tone: 'warn' },
  fail: { glyph: '✕', word: '문제', tone: 'danger' },
  skipped: { glyph: '–', word: '안 함', tone: 'muted' },
};

function levelLook(
  level: RunVerification['level'],
  status: Task['status'],
): Pick<VerificationView, 'tone' | 'glyph' | 'label'> {
  switch (level) {
    case 'verified':
      return { tone: 'ok', glyph: '✓', label: '확인 끝' };
    case 'unverified':
      return { tone: 'caution', glyph: '?', label: '확인 못 함' };
    case 'needs-review':
      // Accepted since: nothing is asked of the owner any more, but what was found still stands.
      return status === 'needs-review'
        ? { tone: 'attention', glyph: '!', label: '확인 필요' }
        : { tone: 'caution', glyph: '!', label: '걸리는 점 있음' };
  }
}

/**
 * null = draw nothing: no record (older task, or one that wrote no code), a
 * task that is going or stopped, or a 'verified' record on a 봐주세요 task —
 * something changed after it was written (a rollback), so a green line would
 * claim more than is known.
 */
export function verificationView(record: RunVerification | null, status: Task['status']): VerificationView | null {
  if (!record || !hasVerification(status)) return null;
  if (record.level === 'verified' && status === 'needs-review') return null;
  return {
    ...levelLook(record.level, status),
    headline: record.headline,
    items: record.items.map((item) => ({ ...ITEM[item.status], text: item.text })),
  };
}
