import { useCallback, useEffect, useState } from 'react';
import { getBriefing, type Briefing as BriefingData, type BriefingItem } from '../api/client';
import { useRunStore } from '../store/runStore';

/**
 * "없는 동안 이런 일이 있었습니다." — the first thing the owner sees (M32).
 *
 * Every number here was already somewhere on this page. What was missing was
 * anyone saying what it added up to: the owner had to open the dashboard, read
 * four panels and assemble the conclusion themselves. A tool that works all
 * night and then makes you do the reading is an instrument panel; one that
 * greets you with "2가지만 봐주시면 돼요" is an assistant.
 *
 * The first version said that, then immediately made you read again. It split
 * the answer across four separately-headed lists — 봐주세요 / 실패 / 대기 /
 * 반영 — so "what do I do?" had four scan paths instead of one, and it ended
 * with a single run-on sentence carrying five unrelated facts (running,
 * sleeping, lessons, studies, suggestions) that had to be parsed word by word
 * to find the number you wanted. Every row also carried its own
 * "비서에게 물어보기" button; at sixteen rows that is sixteen buttons saying
 * the same thing.
 *
 * So this is one list and one strip:
 *
 * - **One list**, ordered by what blocks what — a failure stops the queue
 *   behind it, so it outranks a review request, which outranks work that is
 *   merely waiting on a click. The tone label lives in a fixed column so the
 *   titles line up and the eye runs straight down them.
 * - **Three rows at most.** The queue below is the complete list; a briefing
 *   that reprints it is not a briefing.
 * - **One strip of numbers**, each labelled, tabular, and only present when
 *   it is non-zero. Facts you scan rather than read.
 * - **The whole row is the button.** Clicking asks the assistant about that
 *   item, which is what the repeated buttons did, minus the repetition.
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

type Tone = 'danger' | 'warn' | 'ok';

interface Row {
  item: BriefingItem;
  label: string;
  tone: Tone;
  /** What to put in the assistant's box when this row is clicked. */
  ask: string;
}

const TONE_COLOR: Record<Tone, string> = {
  danger: 'var(--danger)',
  warn: 'var(--warn)',
  ok: 'var(--ok)',
};

/** Rows the owner must act on, hardest-blocking first. */
function buildRows(needsYou: BriefingData['needsYou']): Row[] {
  return [
    // A failure holds back everything queued behind it in the same folder,
    // so it is always the first thing to look at.
    ...needsYou.failed.map((item) => ({
      item,
      label: '멈춤',
      tone: 'danger' as const,
      ask: `"${item.title}" 왜 실패했어?`,
    })),
    ...needsYou.needsReview.map((item) => ({
      item,
      label: '봐주세요',
      tone: 'warn' as const,
      ask: `"${item.title}" 팀장이 뭐라고 했어?`,
    })),
    // Blocked work is a symptom of a failure already listed above, so it sits
    // below the cause rather than competing with it.
    ...needsYou.blocked.map((item) => ({
      item,
      label: '대기',
      tone: 'warn' as const,
      ask: `"${item.title}" 뭐 때문에 못 하고 있어?`,
    })),
    ...needsYou.readyToMerge.map((item) => ({
      item,
      label: '올리면 끝',
      tone: 'ok' as const,
      ask: `"${item.title}" 뭘 바꾼 거야?`,
    })),
  ];
}

/** One line: what state it is in, what it is, where, and why. */
function ActionRow({ row, onAsk, busy }: { row: Row; onAsk: () => void; busy: boolean }) {
  const { item, label, tone } = row;

  return (
    <button
      type="button"
      onClick={onAsk}
      disabled={busy}
      className="brief-row group w-full text-left"
      title={`${item.title} — 비서에게 물어보기`}
    >
      <span className="flex items-center gap-2.5">
        <span
          className="brief-tag shrink-0"
          style={{ color: TONE_COLOR[tone], borderColor: TONE_COLOR[tone] }}
        >
          {label}
        </span>
        <span className="min-w-0 flex-1 truncate text-[13.5px]" style={{ color: 'var(--text-1)' }}>
          {item.title}
        </span>
        <span
          className="hidden shrink-0 text-[11.5px] sm:inline"
          style={{ color: 'var(--text-4)' }}
        >
          {item.workspace}
        </span>
        <span className="brief-arrow shrink-0 text-[12px]" aria-hidden="true">
          {busy ? '묻는 중…' : '물어보기 →'}
        </span>
      </span>
      {/* The reason is the difference between "something failed" and "here is
          what to do about it". One line — the full text is a question away. */}
      {item.reason && (
        <span
          className="mt-1 block truncate text-[12px]"
          // Lands exactly under the title rather than under the tag: tag width
          // (3.4rem) plus the flex gap (0.625rem). A few pixels off and the
          // line reads as a separate item instead of as this one's reason.
          style={{ color: 'var(--text-3)', paddingLeft: 'calc(3.4rem + 0.625rem)' }}
        >
          {item.reason}
        </span>
      )}
    </button>
  );
}

/** A number worth glancing at. Rendered only when it is not zero. */
function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  if (value === 0) return null;
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="text-[12px]" style={{ color: 'var(--text-3)' }}>
        {label}
      </span>
      <span className="nums text-[13px] font-semibold" style={{ color: tone ?? 'var(--text-1)' }}>
        {value}
      </span>
    </span>
  );
}

export function Briefing() {
  const tasks = useRunStore((s) => s.tasks);
  const studyTick = useRunStore((s) => s.studyTick);
  const hydrated = useRunStore((s) => s.hydrated);
  const sendAsk = useRunStore((s) => s.sendAsk);
  const setChatTab = useRunStore((s) => s.setChatTab);
  const asking = useRunStore((s) => s.asking);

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
  const rows = buildRows(needsYou);

  // Nothing happened and nothing is wrong — say nothing rather than greet an
  // empty room every time the page is opened.
  if (rows.length === 0 && done.length === 0 && now.running.length === 0) return null;

  const shown = rows.slice(0, 3);

  const headline =
    rows.length > 0
      ? `${rows.length}가지만 봐주시면 돼요`
      : now.running.length > 0
        ? '지금도 일하고 있어요'
        : `${done.length}개를 끝냈어요`;

  return (
    // The briefing is the assistant talking, so it carries the one mark the
    // rest of the page does not: faint corner brackets.
    <section className="panel panel-live hud flex flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            {greeting()} · {sinceLabel(data.since)} 있었던 일이에요
          </p>
          <h2
            className="mt-0.5 text-[17px] font-semibold tracking-[-0.01em]"
            style={{ color: 'var(--text-1)' }}
          >
            {headline}
          </h2>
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

      {shown.length > 0 && (
        <div className="flex flex-col gap-1">
          {shown.map((row) => (
            <ActionRow
              key={row.item.taskId}
              row={row}
              busy={asking}
              // Straight to the assistant, answer already on its way. This used
              // to only fill the composer and wait for a second click; the
              // extra step bought nothing, because a question you chose from a
              // list is a question you already meant to ask.
              onAsk={() => {
                setChatTab('assistant');
                void sendAsk(row.ask);
              }}
            />
          ))}
          {rows.length > shown.length && (
            <p className="px-2 pt-1 text-[12px]" style={{ color: 'var(--text-4)' }}>
              외 {rows.length - shown.length}개는 아래 할 일 목록에 있어요
            </p>
          )}
        </div>
      )}

      {/* Facts to glance at, not a sentence to read. The quiet payoff of
          leaving it running lives here: it finished things, and it got better
          at its job — both easy to miss when only problems get reported. */}
      <div
        className="flex flex-wrap items-baseline gap-x-5 gap-y-2 pt-1"
        style={{ borderTop: '1px solid var(--line)' }}
      >
        <Stat label="끝낸 일" value={done.length} tone="var(--ok)" />
        <Stat label="진행 중" value={now.running.length} tone="var(--ok)" />
        <Stat label="대기" value={now.waiting} />
        <Stat label="새로 배운 것" value={grew.newLessons} />
        <Stat label="반복해서 틀린 것" value={grew.repeatedLessons} tone="var(--warn)" />
        <Stat label="공부한 팀원" value={grew.studiedRoles.length} />
        <Stat label="해볼 만한 제안" value={data.suggestions} />
        {now.sleeping && now.sleepUntil && (
          <span className="text-[12.5px]" style={{ color: 'var(--accent-hi)' }}>
            사용량을 다 써서 {timeKo(now.sleepUntil)}에 일어나요
          </span>
        )}
      </div>
    </section>
  );
}
