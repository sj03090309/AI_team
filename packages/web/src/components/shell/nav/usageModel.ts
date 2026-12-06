import { usageReadingText, type QuotaState } from '@aiteam/shared';
import { compactCount } from '../../../format';
import { windowProgress } from '../../../quotaWindow';
import { etaLabel } from '../../term/statusModel';

/*
 * The usage card at the foot of the left column. The plan's real cap is not
 * known (see quotaWindow.ts), so the bar is the five-hour window's clock — how
 * much of it has gone. A "% used" is shown only as its own line, and only when
 * Claude itself said the number (M59, `usageLine`). Pure so every state can be
 * tested.
 */

/** 'yielding' = M59 내 몫 남기기: new stages wait for the owner's hours to end. */
export type UsageKind = 'loading' | 'unknown' | 'window' | 'idle' | 'sleeping' | 'yielding';

export interface ClaudeUsage {
  kind: UsageKind;
  /** 0..1, how much of the window has passed. A full bar while resting. */
  frac: number;
  /** The one line under the bar. */
  text: string;
  /** Longer explanation for the tooltip. */
  title: string;
  /** "이번 5시간 창 62% 사용" — only when Claude said so and that window has not refilled yet (M59). */
  usageLine: string | null;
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

/** The reading's line, or null when there is none or its window has already refilled. */
export function usageLineOf(quota: Pick<QuotaState, 'usageReading'> | null, now: number): string | null {
  const reading = quota?.usageReading;
  if (!reading) return null;
  const resetsAt = Date.parse(reading.resetsAt);
  if (Number.isNaN(resetsAt) || resetsAt <= now) return null;
  return usageReadingText(reading);
}

const USAGE_NOTE = ' 퍼센트는 Claude가 알려 준 값이에요.';

/**
 * The five-hour clock: the team's own window if one is open, else the one
 * Claude reported (M59) — the owner may have opened it in their own Claude
 * Code, and "아직 쓰지 않았어요" next to "72% 사용" would contradict itself.
 */
function windowClock(quota: QuotaState, now: number) {
  const own = windowProgress(quota, now);
  if (own) return own;
  const reading = quota.usageReading;
  if (reading?.windowType !== 'five_hour') return null;
  return windowProgress({ windowStartedAt: null, windowResetAt: reading.resetsAt }, now);
}

export function claudeUsage(quota: QuotaState | null, hydrated: boolean, now: number): ClaudeUsage {
  if (!hydrated) return { kind: 'loading', frac: 0, text: '', title: '', usageLine: null };
  // No quota after the first load means that load failed: say so, not "nothing used".
  if (!quota) {
    return { kind: 'unknown', frac: 0, text: '사용량을 불러오지 못했어요', title: '서버에 연결되면 다시 보여요.', usageLine: null };
  }
  const usageLine = usageLineOf(quota, now);
  const note = usageLine ? USAGE_NOTE : '';
  const gate = quota.usageGate;
  const gateUntil = gate ? etaLabel(gate.until, now) : null;
  // M59: held back on purpose, not out of allowance — say which, and until when.
  if (gate && gateUntil && gate.kind === 'window-end') {
    return {
      kind: 'sleeping',
      frac: 1,
      text: `거의 다 써서 큰 일은 ${gateUntil}에 시작해요`,
      title: `창이 끝나갈 때 큰 구현 단계를 시작했다가 중간에 끊기지 않도록, 사용량이 다시 채워진 뒤에 시작해요.${note}`,
      usageLine,
    };
  }
  if (gate && gateUntil && gate.kind === 'yield') {
    const win = windowClock(quota, now);
    return {
      kind: 'yielding',
      frac: win?.frac ?? 0,
      text: `내 몫 남겨두는 중 · ${gateUntil}에 다시`,
      title: `정해 둔 내 시간대라서, 내가 쓸 몫을 남기려고 새 단계를 시작하지 않고 기다려요. 하던 단계는 끝까지 해요.${note}`,
      usageLine,
    };
  }
  if (quota.sleeping) {
    const until = etaLabel(quota.sleepUntil, now);
    return {
      kind: 'sleeping',
      frac: 1,
      text: until ? `사용량을 다 썼어요 · ${until}에 다시 시작해요` : '사용량을 다 썼어요 · 곧 다시 시작해요',
      title: `사용량이 다시 채워지면 팀이 알아서 이어서 일해요.${note}`,
      usageLine,
    };
  }
  const win = windowClock(quota, now);
  if (!win) {
    return { kind: 'idle', frac: 0, text: '아직 쓰지 않았어요', title: `${WINDOW_NOTE}${note}`, usageLine };
  }
  return {
    kind: 'window',
    frac: win.frac,
    text: refillText(Date.parse(win.resetAt) - now),
    title: `${WINDOW_NOTE} 이번에 쓴 양 ${quota.windowTokensUsed.toLocaleString('ko-KR')}${note ? `.${note}` : ''}`,
    usageLine,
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
