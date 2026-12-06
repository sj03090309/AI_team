import { useEffect, useMemo, useRef, useState } from 'react';
import type { Artifact, DiffPayload } from '@aiteam/shared';
import { personaFor, roleKo } from '../agents';
import { dayLabel, headline, whenLabel } from '../format';
import { useRunStore } from '../store/runStore';
import { AssistantPanel } from './AssistantPanel';
import { Markdown } from './Markdown';

type ChatItem =
  | { kind: 'agent'; id: string; at: string; artifact: Artifact }
  | { kind: 'system'; id: string; at: string; icon: string; text: string };

/** Artifact types whose payload is a git diff — all of them render the patch. */
const CODE_ARTIFACT_TYPES = new Set(['diff', 'ui-diff', 'rework']);

const ARTIFACT_VERB: Record<string, string> = {
  plan: '무엇을 만들지 정리했어요',
  design: '화면을 어떻게 만들지 그렸어요',
  diff: '실제로 만들었어요',
  review: '만든 걸 검토했어요',
  'security-review': '뚫릴 곳이 없는지 살펴봤어요',
  'ui-diff': '화면을 만들었어요',
  direction: '원하던 방향이 맞는지 봤어요',
  rework: '지적받은 곳을 고쳤어요',
  'test-result': '잘 되는지 하나씩 확인했어요',
};

function summaryOf(a: Artifact): string {
  return (a.payload as { summary?: string } | null)?.summary ?? '';
}

/**
 * The right-hand column: two rooms behind one switch (M29).
 *
 * The team's record and the owner's conversation with the assistant used to
 * share a single scroll, which was right while the assistant only spoke when
 * spoken to. It stopped being right when the assistant began speaking on its
 * own — a 3am failure, an idea it went and found — because those lines landed
 * between two stage hand-offs and read as one more agent reporting in.
 *
 * A tab, not two panels side by side: this column is already the narrow one,
 * and splitting it would have made both halves too short to read.
 */
export function TeamChat() {
  const artifacts = useRunStore((s) => s.artifacts);
  const log = useRunStore((s) => s.activityLog);
  const stages = useRunStore((s) => s.stages);
  const askLog = useRunStore((s) => s.askLog);
  // In the store rather than local state: the briefing asks the assistant a
  // question directly, and the answer has to arrive somewhere the owner is
  // looking (M33).
  const tab = useRunStore((s) => s.chatTab);
  const setTab = useRunStore((s) => s.setChatTab);
  const currentRun = useRunStore((s) => s.currentRun);
  const tasks = useRunStore((s) => s.tasks);
  const viewedRunId = useRunStore((s) => s.viewedRunId);
  const viewRun = useRunStore((s) => s.viewRun);
  const [openId, setOpenId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Two sources, one timeline: the agents' hand-offs and the system's own
  // notes. Both are a record of something that already happened, which is what
  // separates them from the assistant's tab.
  const items: ChatItem[] = useMemo(
    () =>
      [
        ...artifacts.map((a) => ({ kind: 'agent' as const, id: a.id, at: a.createdAt, artifact: a })),
        ...log.map((l) => ({ kind: 'system' as const, id: l.id, at: l.at, icon: l.icon, text: l.text })),
      ].sort((a, b) => a.at.localeCompare(b.at)),
    [artifacts, log],
  );

  // Now that the assistant can speak unprompted, it can speak into a room the
  // owner isn't looking at. The dot is the only thing that makes the split
  // safe: without it, "먼저 말 걸기" would quietly become "혼잣말".
  const seenRef = useRef(askLog.length);
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    if (tab === 'assistant') {
      seenRef.current = askLog.length;
      setUnread(false);
    } else if (askLog.length > seenRef.current) {
      setUnread(true);
    }
  }, [askLog.length, tab]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, tab]);

  // Which task this record belongs to. The chat only ever shows one run, and
  // it used to say nothing about which — a hand-off from two months ago sat
  // there looking like this morning's work.
  const runTask = currentRun ? tasks.find((t) => t.runId === currentRun.id) : undefined;
  const runTitle = runTask?.title || headline(runTask?.prompt ?? currentRun?.task ?? '');
  const live = currentRun?.status === 'running' || currentRun?.status === 'paused';
  // Something is running somewhere else while an old record is open — offer
  // the way back, since that run's events are not landing here.
  const runningElsewhere = tasks.find(
    (t) => t.status === 'running' && t.runId && t.runId !== currentRun?.id,
  );

  /** Who this hand-off goes to (the next stage in the pipeline), if any. */
  function nextRole(producedBy: string): string | null {
    const i = stages.findIndex((s) => s.stage === producedBy);
    if (i === -1 || i + 1 >= stages.length) return null;
    return roleKo(stages[i + 1].stage);
  }

  return (
    <section id="team-chat" className="panel flex h-full min-h-[340px] flex-col">
      <div className="px-4 py-3" style={{ borderBottom: '1px solid var(--line)' }}>
        <div className="tabs" role="tablist" aria-label="대화 종류">
          <button
            type="button"
            role="tab"
            className="tab"
            aria-selected={tab === 'team'}
            onClick={() => setTab('team')}
          >
            팀 대화
            {items.length > 0 && (
              <span className="nums text-[12px]" style={{ color: 'var(--text-3)' }}>
                {items.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            className="tab tab-jarvis"
            aria-selected={tab === 'assistant'}
            onClick={() => setTab('assistant')}
          >
            비서
            {unread && <span className="tab-dot" aria-label="새 소식" />}
          </button>
        </div>
      </div>

      {tab === 'team' && currentRun && (
        <div
          className="flex items-center gap-2 px-4 py-2 text-[12px]"
          style={{ borderBottom: '1px solid var(--line)', background: 'var(--surface-2)' }}
        >
          <span aria-hidden="true" style={{ color: live ? 'var(--accent)' : 'var(--text-4)' }}>
            {live ? '●' : '○'}
          </span>
          <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-2)' }} title={runTitle}>
            {runTitle || '이름 없는 작업'}
          </span>
          {runTask?.engine === 'codex' && (
            <span className="chip shrink-0" title="Codex(ChatGPT 구독)가 작업한 기록이에요">
              Codex
            </span>
          )}
          <span className="shrink-0" style={{ color: 'var(--text-3)' }}>
            {live ? '지금 기록' : `${dayLabel(currentRun.updatedAt)} 기록`}
          </span>
          {runningElsewhere && (viewedRunId || !live) && (
            <button
              type="button"
              className="btn-quiet shrink-0"
              onClick={() => {
                void viewRun(runningElsewhere.runId!).then(() => useRunStore.setState({ viewedRunId: null }));
              }}
              title="지금 일하고 있는 작업의 대화로 돌아가요"
            >
              지금 하는 일 보기
            </button>
          )}
        </div>
      )}

      {tab === 'assistant' ? (
        <AssistantPanel />
      ) : items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <p className="text-[13.5px] font-medium" style={{ color: 'var(--text-2)' }}>
            아직 조용해요
          </p>
          <p className="mt-1 text-[12.5px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
            일이 시작되면 팀원들이 주고받는 이야기가 올라와요.
            <br />
            물어볼 게 있으면 위의 <strong style={{ color: 'var(--jarvis)' }}>비서</strong>를 눌러보세요.
          </p>
        </div>
      ) : (
        <div ref={scrollRef} className="flex flex-1 flex-col gap-3 overflow-y-auto px-4 py-4">
          {items.map((item) =>
            item.kind === 'system' ? (
              /* System lines are dividers, not messages — centred, quiet, and
                 with a hairline so they read as a break in the conversation. */
              <div key={item.id} className="flex items-center gap-2.5 py-0.5">
                <span className="h-px flex-1" style={{ background: 'var(--line)' }} />
                <span
                  className="flex shrink-0 items-center gap-1.5 text-[12px]"
                  style={{ color: 'var(--text-3)' }}
                >
                  <span aria-hidden="true">{item.icon}</span>
                  {item.text}
                </span>
                <span className="h-px flex-1" style={{ background: 'var(--line)' }} />
              </div>
            ) : (
              <AgentMessage
                key={item.id}
                artifact={item.artifact}
                to={nextRole(item.artifact.producedBy)}
                open={openId === item.id}
                onToggle={() => setOpenId((v) => (v === item.id ? null : item.id))}
              />
            ),
          )}
        </div>
      )}
    </section>
  );
}

function AgentMessage({
  artifact,
  to,
  open,
  onToggle,
}: {
  artifact: Artifact;
  to: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  const persona = personaFor(artifact.producedBy);
  const summary = summaryOf(artifact);
  // Every artifact whose payload IS a git diff, not just the backend's. A
  // fullstack run stores the frontend's work as 'ui-diff' and a post-review
  // fix pass as 'rework' (see shared/artifacts.ts), so keying on 'diff' alone
  // hid the changed-file list and the coloured patch for both of them.
  const diff = CODE_ARTIFACT_TYPES.has(artifact.type)
    ? (artifact.payload as DiffPayload)
    : null;

  return (
    <div className="anim-rise flex gap-2.5">
      {/* Avatar carries the teammate's shirt colour from the office roster, so
          the same person is recognisable in both places. */}
      <span
        className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center text-[12px] font-bold"
        style={{
          // The teammate's colour as an outline, with the lighter tint of it as
          // the letter — readable on the dark panel for every shirt colour,
          // which white text on a flat fill was not.
          borderRadius: 'var(--r-sm)',
          border: `1px solid ${persona?.colors.shirt ?? 'var(--line-strong)'}`,
          color: persona?.colors.accent ?? 'var(--text-3)',
          background: 'var(--surface-1)',
        }}
        aria-hidden="true"
      >
        {(persona?.role ?? '?').slice(0, 1)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          <span className="text-[13px] font-semibold" style={{ color: 'var(--text-1)' }} title={persona?.job}>
            {persona?.role ?? artifact.producedBy}
          </span>
          {to && (
            <span className="truncate text-[12px]" style={{ color: 'var(--text-3)' }}>
              → {to}
            </span>
          )}
          <span className="nums ml-auto shrink-0 text-[12px]" style={{ color: 'var(--text-3)' }}>
            {whenLabel(artifact.createdAt)}
          </span>
        </div>

        <div
          className="mt-1.5 px-3.5 py-3"
          style={{
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--line)',
            background: 'var(--surface-2)',
          }}
        >
          <p className="text-[12px] font-medium" style={{ color: 'var(--accent-hi)' }}>
            {ARTIFACT_VERB[artifact.type] ?? artifact.type}
          </p>
          {/* Read-only stages (PM, designer, tech lead) hand over their whole
              deliverable as text, so a single message can be a full spec. Left
              unclamped it stretched the chat column past the height of the
              page. Six lines here; "자세히 보기" opens the rest. */}
          {/* Rendered, not printed raw (M46): the reports are markdown, and the
              owner was reading `---`, `##` and `**` as part of the message.
              Collapsed by height rather than line-clamp, which doesn't hold
              across the block elements a rendered report is made of. */}
          <div
            className={`mt-1 break-words text-[13.5px] leading-relaxed ${open ? '' : 'max-h-[9.6rem] overflow-hidden'}`}
            style={{
              color: 'var(--text-2)',
              ...(!open && summary.length > 280
                ? {
                    maskImage: 'linear-gradient(to bottom, black 72%, transparent)',
                    WebkitMaskImage: 'linear-gradient(to bottom, black 72%, transparent)',
                  }
                : {}),
            }}
          >
            {summary ? <Markdown text={summary} /> : '(내용 없음)'}
          </div>

          {diff && diff.filesChanged.length > 0 && (
            <p className="mt-2 text-[12px]" style={{ color: 'var(--text-3)' }}>
              파일 {diff.filesChanged.length}개를 고쳤어요
            </p>
          )}

          <button type="button" className="btn-quiet mt-2" onClick={onToggle} aria-expanded={open}>
            {open ? '자세히 접기' : '자세히 보기'}
            <span aria-hidden="true" style={{ opacity: 0.7 }}>
              {open ? '▴' : '▾'}
            </span>
          </button>

          {/* Only diff artifacts have anything extra to show down here — for
              text stages the toggle already unclamped the message above, and
              repeating it in a second block just printed it twice. */}
          {open && diff && (
            <div className="anim-rise mt-2.5 pt-2.5" style={{ borderTop: '1px solid var(--line)' }}>
              {/* The base/commit hashes used to sit here. They mean nothing to
                  a non-developer, and the file list already answers "what
                  changed?" — so only the file list stays. */}
              {diff.filesChanged.length > 0 && (
                <>
                  <p className="text-[12px]" style={{ color: 'var(--text-3)' }}>
                    고친 파일
                  </p>
                  <ul className="mt-1 space-y-0.5 font-mono text-[12px]" style={{ color: 'var(--text-2)' }}>
                    {diff.filesChanged.map((f) => (
                      <li key={f} className="truncate" title={f}>
                        · {f}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {diff.patch && <DiffView patch={diff.patch} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A git patch, coloured.
 *
 * The diff was already here — the "자세히 보기" panel has always printed it —
 * but every line was the same grey, so telling an addition from a deletion
 * meant reading each line's first character. Colour is doing the work the
 * monospace font alone could not, with the +/- prefix left in place so it
 * still reads correctly for anyone who cannot see the difference.
 */
function DiffView({ patch }: { patch: string }) {
  const lines = patch.split('\n');
  // Long patches are already capped at storage time; this is a second guard
  // so one huge artifact can't lock up the chat pane while it renders.
  const shown = lines.slice(0, 400);

  return (
    <pre
      className="mt-2 max-h-56 overflow-auto p-2.5 text-[12px] leading-snug"
      style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'var(--bg)' }}
    >
      {shown.map((line, i) => {
        const added = line.startsWith('+') && !line.startsWith('+++');
        const removed = line.startsWith('-') && !line.startsWith('---');
        const hunk = line.startsWith('@@');
        const meta = line.startsWith('diff ') || line.startsWith('+++') || line.startsWith('---');
        return (
          <div
            key={i}
            style={{
              color: added
                ? 'var(--ok)'
                : removed
                  ? 'var(--danger)'
                  : hunk
                    ? 'var(--accent-hi)'
                    : meta
                      ? 'var(--text-4)'
                      : 'var(--text-3)',
              background: added
                ? 'var(--ok-dim)'
                : removed
                  ? 'var(--danger-dim)'
                  : undefined,
            }}
          >
            {line || ' '}
          </div>
        );
      })}
      {lines.length > shown.length && (
        <div style={{ color: 'var(--text-4)' }}>… {lines.length - shown.length}줄 더 있어요</div>
      )}
    </pre>
  );
}
