import type { QuotaState } from '@aiteam/shared';
import { compactCount } from '../../../format';
import { windowProgress } from '../../../quotaWindow';
import { etaLabel } from '../../term/statusModel';

/*
 * The usage card at the foot of the left column. The plan's real cap is not
 * known (see quotaWindow.ts), so the bar is the five-hour window's clock — how
 * much of it has gone — never a "% used". Pure so every state can be tested.
 */

export type UsageKind = 'loading' | 'unknown' | 'window' | 'idle' | 'sleeping';

export interface ClaudeUsage {
  kind: UsageKind;
  /** 0..1, how much of the window has passed. A full bar while resting. */
  frac: number;
  /** The one line under the bar. */
  text: string;
  /** Longer explanation for the tooltip. */
  title: string;
}

/** "2시간 10분 뒤 다시 채워져요" — rounded up, so it never says 0분 while time is left. */
export function refillText(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const span = h > 0 ? (m > 0 ? `${h}시간 ${m}분` : `${h}시간`) : `${m}분`;
  return `${span} 뒤 다시 채워져요`;
}

const WINDOW_NOTE = 'Claude 사용 창 — 다섯 시간마다 다시 채워져요. 막대는 그 다섯 시간 중 지난 시간이에요.';

export function claudeUsage(quota: QuotaState | null, hydrated: boolean, now: number): ClaudeUsage {
  if (!hydrated) return { kind: 'loading', frac: 0, text: '', title: '' };
  // No quota after the first load means that load failed: say so, not "nothing used".
  if (!quota) {
    return { kind: 'unknown', frac: 0, text: '사용량을 불러오지 못했어요', title: '서버에 연결되면 다시 보여요.' };
  }
  if (quota.sleeping) {
    const until = etaLabel(quota.sleepUntil, now);
    return {
      kind: 'sleeping',
      frac: 1,
      text: until ? `사용량을 다 썼어요 · ${until}에 다시 시작해요` : '사용량을 다 썼어요 · 곧 다시 시작해요',
      title: '사용량이 다시 채워지면 팀이 알아서 이어서 일해요.',
    };
  }
  const win = windowProgress(quota, now);
  if (!win) {
    return { kind: 'idle', frac: 0, text: '아직 쓰지 않았어요', title: WINDOW_NOTE };
  }
  return {
    kind: 'window',
    frac: win.frac,
    text: refillText(Date.parse(win.resetAt) - now),
    title: `${WINDOW_NOTE} 이번에 쓴 양 ${quota.windowTokensUsed.toLocaleString('ko-KR')}`,
  };
}

export interface CodexUsage {
  resting: boolean;
  text: string;
}

/**
 * Codex has its own window, separate from Claude's. Shown whenever the server
 * reports one, as the old status line did — null only when it does not.
 */
export function codexUsage(quota: QuotaState | null, now: number): CodexUsage | null {
  const codex = quota?.codex;
  if (!codex) return null;
  if (codex.sleeping) {
    const until = etaLabel(codex.sleepUntil, now);
    return { resting: true, text: until ? `쉬는 중 · ${until}에 다시` : '쉬는 중' };
  }
  return { resting: false, text: codex.windowTokensUsed > 0 ? `${compactCount(codex.windowTokensUsed)} 사용` : '아직 쓰지 않았어요' };
}
