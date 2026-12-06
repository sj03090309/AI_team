import { useCallback, useEffect, useState } from 'react';
import { reasonForDisplay } from '@aiteam/shared';
import {
  acceptTask,
  getBriefing,
  mergeRunPr,
  retryTask,
  type Briefing as BriefingData,
  type BriefingItem,
} from '../api/client';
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
 *
 * Terminal restyle (M54): the greeting and the big headline are gone. The panel
 * is a small header line (`내 차례 N`, with the count per kind in its own
 * colour) over one-line rows — a text symbol, the title, the folder, the
 * reason, the buttons. The decisions above (what shows, in which order, what
 * each button does) are unchanged.
 */

/** When the owner last saw the dashboard. Per-browser, hence localStorage. */
const LAST_SEEN_KEY = 'aiteam.lastSeenAt';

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
  /**
   * One text character that says the same thing as `label`, so the kind is
   * never carried by colour alone (✕ 멈춤, ! 봐주세요, ‖ 대기, ↑ 올리면 끝).
   */
  symbol: string;
  tone: Tone;
  /**
   * What pressing this row actually does (M45).
   *
   * The briefing used to hand every row to the assistant — one click seeded a
   * question, then you read the answer, then you went and pressed the real
   * button somewhere else. But the owner already knows what a 멈춤 row needs:
   * it needs retrying. Routing that through a conversation was three steps
   * where one would do.
   *
   * `null` means there is nothing to press. A 대기 row is a symptom of a
   * failure listed above it, and retrying the symptom does nothing — fixing
   * the cause releases it.
   */
  fix: 'retry' | 'merge' | null;
  /**
   * A second, quieter answer (M46): a 봐주세요 can also be accepted as it is.
   * Retrying spends tokens on what may be a list of nits.
   */
  alt?: 'accept';
}

const TONE_COLOR: Record<Tone, string> = {
  danger: 'var(--danger)',
  warn: 'var(--warn)',
  ok: 'var(--ok)',
};

const FIX_LABEL: Record<'retry' | 'merge' | 'accept', string> = {
  retry: '다시 시도',
  merge: '반영하기',
  accept: '괜찮아요',
};

/** Rows the owner must act on, hardest-blocking first. */
function buildRows(needsYou: BriefingData['needsYou']): Row[] {
  return [
    // A failure holds back everything queued behind it in the same folder,
    // so it is always the first thing to look at.
    ...needsYou.failed.map((item) => ({
      item,
      label: '멈춤',
      symbol: '✕',
      tone: 'danger' as const,
      fix: 'retry' as const,
    })),
    ...needsYou.needsReview.map((item) => ({
      item,
      label: '봐주세요',
      symbol: '!',
      tone: 'warn' as const,
      fix: 'retry' as const,
      alt: 'accept' as const,
    })),
    // Blocked work is a symptom of a failure already listed above, so it sits
    // below the cause rather than competing with it — and has no button of its
    // own, because the thing to press is the cause's.
    ...needsYou.blocked.map((item) => ({
      item,
      label: '대기',
      symbol: '‖',
      tone: 'warn' as const,
      fix: null,
    })),
    ...needsYou.readyToMerge.map((item) => ({
      item,
      label: '올리면 끝',
      symbol: '↑',
      tone: 'ok' as const,
      fix: 'merge' as const,
    })),
  ];
}

/** How many rows of each kind, in the order the rows themselves come. */
function countByKind(rows: Row[]): { label: string; symbol: string; tone: Tone; count: number }[] {
  const out: { label: string; symbol: string; tone: Tone; count: number }[] = [];
  for (const r of rows) {
    const hit = out.find((o) => o.label === r.label);
    if (hit) hit.count += 1;
    else out.push({ label: r.label, symbol: r.symbol, tone: r.tone, count: 1 });
  }
  return out;
}

/** One line: what state it is in, what it is, where, why — and the fix. */
function ActionRow({
  row,
  onFix,
  onAlt,
  busy,
  done,
}: {
  row: Row;
  onFix: () => void;
  onAlt: () => void;
  busy: boolean;
  done: boolean;
}) {
  const { item, label, symbol, tone, fix, alt } = row;
  const reason = reasonForDisplay(item.reason);

  return (
    <li className="row py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className="w-4 shrink-0 text-center text-[13px] font-bold"
          style={{ color: TONE_COLOR[tone] }}
          title={label}
          aria-hidden="true"
        >
          {symbol}
        </span>
        <span className="sr-only">{label}</span>
        <span
          className="min-w-[8rem] flex-1 truncate text-[13px]"
          style={{ color: 'var(--text-1)' }}
          title={item.title}
        >
          {item.title}
        </span>
        <span
          className="hidden max-w-[10rem] shrink-0 truncate text-[12px] sm:inline"
          style={{ color: 'var(--text-3)' }}
          title={item.workspace}
        >
          {item.workspace}
        </span>

        {/* The row is no longer a doorway to a conversation — it carries the
            button that resolves it. A 대기 row gets none, because the thing to
            press belongs to the failure above it. */}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!done && alt && (
            <button
              type="button"
              onClick={onAlt}
              disabled={busy}
              className="btn-quiet shrink-0 px-1 py-1"
              title="팀장의 지적을 확인했고, 이대로 끝난 걸로 할게요"
            >
              {FIX_LABEL[alt]}
            </button>
          )}
          {done ? (
            <span className="shrink-0 text-[12px]" style={{ color: 'var(--ok)' }}>
              ✓ 처리했어요
            </span>
          ) : fix ? (
            <button
              type="button"
              onClick={onFix}
              disabled={busy}
              className="btn-ghost shrink-0 px-2.5 py-1 text-[12.5px]"
              style={
                fix === 'merge'
                  ? { minHeight: 32, borderColor: 'var(--warn)', color: 'var(--warn)' }
                  : { minHeight: 32 }
              }
              title={
                fix === 'merge'
                  ? '확인한 변경 내용을 진짜 프로젝트에 합쳐요'
                  : '멈춘 지점부터 이어서 다시 해요'
              }
            >
              {busy ? '…' : FIX_LABEL[fix]}
            </button>
          ) : (
            <span className="shrink-0 text-[12px]" style={{ color: 'var(--text-3)' }}>
              앞 작업 먼저
            </span>
          )}
        </div>
      </div>

      {/* The reason is the difference between "something failed" and "here is
          what to do about it". */}
      {reason && (
        <p
          className="mt-0.5 truncate pl-6 text-[12px]"
          // pl-6 is the symbol's w-4 plus the row's gap-x-2, so the line sits
          // exactly under the title and reads as this item's reason rather
          // than as a separate one.
          style={{ color: 'var(--text-3)' }}
          title={reason}
        >
          {reason}
        </p>
      )}
    </li>
  );
}

/** A number worth glancing at. Rendered only when it is not zero. */
function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  if (value === 0) return null;
  return (
    <span className="flex items-baseline gap-1.5">
      <span style={{ color: 'var(--text-3)' }}>{label}</span>
      <span className="nums font-semibold" style={{ color: tone ?? 'var(--text-1)' }}>
        {value}
      </span>
    </span>
  );
}

export function Briefing() {
  const tasks = useRunStore((s) => s.tasks);
  const studyTick = useRunStore((s) => s.studyTick);
  const hydrated = useRunStore((s) => s.hydrated);
  const loadTasks = useRunStore((s) => s.loadTasks);

  const [data, setData] = useState<BriefingData | null>(null);
  /** taskId currently being acted on, and the ones already handled this visit. */
  const [busyId, setBusyId] = useState<string | null>(null);
  const [handled, setHandled] = useState<Set<string>>(new Set());
  const [fixError, setFixError] = useState<string | null>(null);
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

  /**
   * Does the thing the row describes (M45).
   *
   * Retry and merge are the two real repairs the briefing can name, and both
   * already exist as ordinary endpoints — this just stops making the owner
   * walk to them. Failures are surfaced inline rather than thrown away: a
   * button that silently does nothing is the exact bug this dashboard has
   * produced three times already.
   */
  async function applyFix(row: Row, which: Row['fix'] | 'accept' = row.fix): Promise<boolean> {
    const { item } = row;
    const fix = which;
    if (!fix) return false;
    try {
      if (fix === 'accept') {
        const r = await acceptTask(item.taskId);
        if (r.publishError) setFixError(r.publishError);
      } else if (fix === 'retry') {
        await retryTask(item.taskId);
      } else {
        if (!item.runId) return false;
        await mergeRunPr(item.runId);
      }
      setHandled((prev) => new Set(prev).add(item.taskId));
      return true;
    } catch (err) {
      setFixError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async function fixOne(row: Row, which: Row['fix'] | 'accept' = row.fix) {
    setBusyId(row.item.taskId);
    setFixError(null);
    await applyFix(row, which);
    setBusyId(null);
    await loadTasks();
    refresh();
  }

  /**
   * One press for everything that can be retried.
   *
   * Deliberately excludes 반영하기. Retrying is local and reversible — the
   * worst case is tokens spent on this machine. Merging pushes commits onto a
   * branch shared with everyone else, and "fix it all" is not the frame in
   * which anyone should land three PRs they haven't looked at.
   */
  async function fixAllRetryable(retryable: Row[]) {
    setFixError(null);
    for (const row of retryable) {
      setBusyId(row.item.taskId);
      await applyFix(row);
    }
    setBusyId(null);
    await loadTasks();
    refresh();
  }

  if (!data || dismissed) return null;

  const { needsYou, done, now, grew } = data;
  const rows = buildRows(needsYou);

  // Nothing happened and nothing is wrong — say nothing rather than greet an
  // empty room every time the page is opened.
  if (rows.length === 0 && done.length === 0 && now.running.length === 0) return null;

  const shown = rows.slice(0, 3);
  // Every row that can be repaired without leaving this machine. Merges are
  // excluded on purpose — see fixAllRetryable.
  const retryable = rows.filter((r) => r.fix === 'retry' && !handled.has(r.item.taskId));

  // Said in the header only when there is nothing to act on — otherwise the
  // count already is the headline, and the rows say the rest.
  const aside =
    rows.length > 0
      ? `${sinceLabel(data.since)} 있었던 일`
      : now.running.length > 0
        ? '지금도 일하고 있어요'
        : `${done.length}개를 끝냈어요`;

  const hasFacts =
    done.length > 0 ||
    now.running.length > 0 ||
    now.waiting > 0 ||
    grew.newLessons > 0 ||
    grew.repeatedLessons > 0 ||
    grew.studiedRoles.length > 0 ||
    data.suggestions > 0 ||
    (now.sleeping && now.sleepUntil != null);

  return (
    <section className="panel flex flex-col" aria-labelledby="briefing-title">
      <div className="panel-head">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 id="briefing-title" className="h-title">
            내 차례 <span className="nums">{rows.length}</span>
          </h2>
          {/* What the number is made of. Symbol and word beside every count, so
              the colour is a hint and not the message. */}
          {countByKind(rows).map((k) => (
            <span key={k.label} className="flex items-baseline gap-1 text-[12px]">
              <span aria-hidden="true" style={{ color: TONE_COLOR[k.tone] }}>
                {k.symbol}
              </span>
              <span style={{ color: 'var(--text-3)' }}>{k.label}</span>
              <span className="nums font-bold" style={{ color: TONE_COLOR[k.tone] }}>
                {k.count}
              </span>
            </span>
          ))}
        </div>
        <div className="flex shrink-0 items-baseline gap-3">
          <span
            className={`text-[12px] ${rows.length > 0 ? 'hidden sm:inline' : ''}`}
            style={{ color: 'var(--text-3)' }}
          >
            {aside}
          </span>
          <button
            type="button"
            className="btn-quiet -my-2 -mr-2 px-2 py-2"
            onClick={() => setDismissed(true)}
            title="이번에는 접어둘게요"
          >
            닫기
          </button>
        </div>
      </div>

      {shown.length > 0 && (
        <div className="flex flex-col">
          <ul className="flex flex-col divide-y divide-[color:var(--line)]">
            {shown.map((row) => (
              <ActionRow
                key={row.item.taskId}
                row={row}
                busy={busyId === row.item.taskId}
                done={handled.has(row.item.taskId)}
                onFix={() => void fixOne(row)}
                onAlt={() => void fixOne(row, row.alt)}
              />
            ))}
          </ul>
          {rows.length > shown.length && (
            <p
              className="px-4 py-2 text-[12px]"
              style={{ color: 'var(--text-3)', borderTop: '1px solid var(--line)' }}
            >
              외 {rows.length - shown.length}개는 아래 할 일 목록에 있어요
            </p>
          )}

          {/* The one press the owner actually wants on a bad morning. Only
              appears when it would do more than the row buttons already do. */}
          {retryable.length > 1 && (
            <div className="px-4 py-2" style={{ borderTop: '1px solid var(--line)' }}>
              <button
                type="button"
                className="btn-primary px-3 py-1.5 text-[13px]"
                style={{ minHeight: 32 }}
                onClick={() => void fixAllRetryable(retryable)}
                disabled={busyId !== null}
              >
                {busyId !== null ? '맡기는 중…' : `${retryable.length}개 전부 다시 시도`}
              </button>
            </div>
          )}

          {fixError && (
            <p
              className="break-words px-4 py-2 text-[12.5px]"
              style={{ color: 'var(--danger)', borderTop: '1px solid var(--line)' }}
              role="alert"
            >
              {fixError}
            </p>
          )}
        </div>
      )}

      {/* Facts to glance at, not a sentence to read — one small line. The quiet
          payoff of leaving it running lives here: it finished things, and it
          got better at its job — both easy to miss when only problems get
          reported. */}
      {hasFacts && (
        <div
          className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-4 py-2 text-[12px]"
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
            <span style={{ color: 'var(--accent-hi)' }}>
              사용량을 다 써서 {timeKo(now.sleepUntil)}에 일어나요
            </span>
          )}
        </div>
      )}
    </section>
  );
}
