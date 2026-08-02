import { useCallback, useEffect, useState } from 'react';
import { getBriefing, type Briefing as BriefingData, type BriefingItem } from '../api/client';
import { useRunStore } from '../store/runStore';

/**
 * "없는 동안 이런 일이 있었습니다."
 *
 * Every number here was already somewhere on this page. What was missing was
 * anyone saying what it added up to — the owner had to open the dashboard,
 * read four panels and assemble the conclusion themselves. A tool that works
 * all night and then makes you do the reading is an instrument panel; one that
 * greets you with "5개 끝냈고 2개는 봐주셔야 해요" is an assistant.
 *
 * Ordered by who has to act. What needs the owner comes first — everything
 * else is context for it.
 */

/** When the owner last saw the dashboard. Per-browser, hence localStorage. */
const LAST_SEEN_KEY = 'aiteam.lastSeenAt';

function greeting(): string {
  const h = new Date().getHours();
  if (h < 5) return '늦었네요';
  if (h < 11) return '좋은 아침이에요';
  if (h < 18) return '안녕하세요';
  return '좋은 저녁이에요';
}

function sinceLabel(since: string | null): string {
  if (!since) return '지금까지';
  const hours = (Date.now() - new Date(since).getTime()) / 3_600_000;
  if (hours < 1) return '조금 전부터';
  if (hours < 24) return `${Math.round(hours)}시간 동안`;
  return `${Math.round(hours / 24)}일 동안`;
}

function timeKo(iso: string): string {
  return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

/** One actionable row. `tone` drives the left rule and the label colour. */
function ActionGroup({
  label,
  hint,
  items,
  tone,
  ask,
}: {
  label: string;
  hint: string;
  items: BriefingItem[];
  tone: 'warn' | 'danger' | 'ok';
  /** What to put in the assistant's box when the owner wants to know more. */
  ask: (item: BriefingItem) => string;
}) {
  const setAskDraft = useRunStore((s) => s.setAskDraft);
  if (items.length === 0) return null;
  const color = tone === 'danger' ? 'var(--danger)' : tone === 'ok' ? 'var(--ok)' : 'var(--warn)';

  return (
    <div className="pl-3" style={{ borderLeft: `2px solid ${color}` }}>
      <p className="flex items-baseline gap-2">
        <span className="text-[13.5px] font-semibold" style={{ color }}>
          {label} {items.length}
        </span>
        <span className="text-[12px]" style={{ color: 'var(--text-3)' }}>
          {hint}
        </span>
      </p>
      <ul className="mt-1.5 flex flex-col gap-1.5">
        {items.slice(0, 4).map((it) => (
          <li key={it.taskId} className="min-w-0">
            <p className="truncate text-[13px]" style={{ color: 'var(--text-2)' }} title={it.title}>
              {it.title}
              <span className="ml-1.5 text-[11.5px]" style={{ color: 'var(--text-4)' }}>
                📁 {it.workspace}
              </span>
            </p>
            {/* The reason is the difference between "something failed" and
                "here is what to do about it". */}
            {it.reason && (
              <p
                className="line-clamp-2 text-[11.5px] leading-snug"
                style={{ color: 'var(--text-3)' }}
                title={it.reason}
              >
                {it.reason}
              </p>
            )}
            {/* The report says what happened; only the assistant can say why.
                Until M25 the two lived on the same screen with nothing joining
                them, so "왜?" meant retyping the task's name into the chat box
                by hand. This drops the question in the composer — unsent, so
                the owner still decides. */}
            <button
              type="button"
              className="btn-quiet mt-0.5 text-[11.5px]"
              onClick={() => setAskDraft(ask(it))}
            >
              비서에게 물어보기
            </button>
          </li>
        ))}
        {items.length > 4 && (
          <li className="text-[12px]" style={{ color: 'var(--text-4)' }}>
            외 {items.length - 4}개 — 아래 목록에서 볼 수 있어요
          </li>
        )}
      </ul>
    </div>
  );
}

export function Briefing() {
  const tasks = useRunStore((s) => s.tasks);
  const studyTick = useRunStore((s) => s.studyTick);
  const hydrated = useRunStore((s) => s.hydrated);

  const [data, setData] = useState<BriefingData | null>(null);
  /**
   * Frozen at mount. If this tracked "now" it would empty itself while being
   * read — the report is about the stretch the owner was away for, so the
   * window it covers must not move under them.
   */
  const [since] = useState<string | null>(() => localStorage.getItem(LAST_SEEN_KEY));
  const [dismissed, setDismissed] = useState(false);

  const refresh = useCallback(() => {
    getBriefing(since)
      .then(setData)
      .catch(() => setData(null));
  }, [since]);

  useEffect(refresh, [tasks, studyTick, refresh]);

  // Mark this visit only once the page has actually loaded, so a tab opened
  // and closed before anything rendered doesn't count as "seen".
  useEffect(() => {
    if (!hydrated) return;
    const id = setTimeout(() => localStorage.setItem(LAST_SEEN_KEY, new Date().toISOString()), 4000);
    return () => clearTimeout(id);
  }, [hydrated]);

  if (!data || dismissed) return null;

  const { needsYou, done, now, grew } = data;
  const actionCount =
    needsYou.needsReview.length +
    needsYou.failed.length +
    needsYou.blocked.length +
    needsYou.readyToMerge.length;

  // Nothing happened and nothing is wrong — say nothing rather than greet an
  // empty room every time the page is opened.
  if (actionCount === 0 && done.length === 0 && now.running.length === 0) return null;

  const headline =
    actionCount > 0
      ? `${actionCount}가지는 봐주셔야 해요`
      : now.running.length > 0
        ? '지금도 일하고 있어요'
        : `${done.length}개를 끝냈어요`;

  return (
    // The briefing is the assistant talking, so it gets the HUD treatment the
    // rest of the page does not: corner brackets and one slow pass of light.
    // Restricted to this one panel on purpose — on every panel the brackets
    // would be wallpaper and would stop meaning "this is a readout".
    <section className="panel panel-live hud hud-scan flex flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[16px] font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-1)' }}>
            {greeting()}. {headline}
          </h2>
          <p className="mt-1 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            {sinceLabel(data.since)} 있었던 일이에요
            {done.length > 0 && ` · 끝낸 일 ${done.length}개`}
            {now.waiting > 0 && ` · 대기 ${now.waiting}개`}
          </p>
        </div>
        <button
          type="button"
          className="btn-quiet shrink-0"
          onClick={() => setDismissed(true)}
          title="이번에는 접어둘게요"
        >
          닫기
        </button>
      </div>

      {actionCount > 0 && (
        <div className="flex flex-col gap-3">
          <ActionGroup
            label="봐주세요"
            hint="다 만들었는데 팀장이 수정을 요구했어요"
            items={needsYou.needsReview}
            tone="warn"
            ask={(it) => `"${it.title}" 팀장이 뭐라고 했어?`}
          />
          <ActionGroup
            label="실패"
            hint="멈췄어요 — 다시 시도하거나 지워주세요"
            items={needsYou.failed}
            tone="danger"
            ask={(it) => `"${it.title}" 왜 실패했어?`}
          />
          <ActionGroup
            label="대기 중"
            hint="앞 작업이 실패해서 멈춰 있어요"
            items={needsYou.blocked}
            tone="warn"
            ask={(it) => `"${it.title}" 뭐 때문에 못 하고 있어?`}
          />
          <ActionGroup
            label="반영만 하면 돼요"
            hint="검토까지 끝나서 올릴 준비가 됐어요"
            items={needsYou.readyToMerge}
            tone="ok"
            ask={(it) => `"${it.title}" 뭘 바꾼 거야?`}
          />
        </div>
      )}

      {/* The quiet payoff of leaving it running: it finished things, and it
          got better at its job. Both are easy to miss when only problems are
          reported. */}
      <p className="text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
        {now.running.length > 0 && (
          <>
            지금은 <strong style={{ color: 'var(--ok)' }}>{now.running.length}곳</strong>에서 일하는 중이에요.{' '}
          </>
        )}
        {now.sleeping && now.sleepUntil && (
          <>
            사용량을 다 써서 <strong style={{ color: 'var(--accent-hi)' }}>{timeKo(now.sleepUntil)}</strong>에
            일어나 이어서 해요.{' '}
          </>
        )}
        {grew.newLessons > 0 && <>새로 배운 게 {grew.newLessons}가지 있어요. </>}
        {grew.studiedRoles.length > 0 && (
          <>{grew.studiedRoles.length}명이 자기 분야를 공부했고요. </>
        )}
        {grew.repeatedLessons > 0 && (
          <>
            <strong style={{ color: 'var(--warn)' }}>{grew.repeatedLessons}가지</strong>는 팀이 반복해서
            틀리는 부분이라 눈여겨볼 만해요.{' '}
          </>
        )}
        {data.suggestions > 0 && <>해보면 좋을 제안도 {data.suggestions}개 있어요.</>}
      </p>
    </section>
  );
}
