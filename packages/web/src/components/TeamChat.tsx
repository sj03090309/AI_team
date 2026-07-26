import { useEffect, useMemo, useRef, useState } from 'react';
import type { Artifact, DiffPayload } from '@aiteam/shared';
import { personaFor, roleKo } from '../agents';
import { useRunStore } from '../store/runStore';

type ChatItem =
  | { kind: 'agent'; id: string; at: string; artifact: Artifact }
  | { kind: 'system'; id: string; at: string; icon: string; text: string };

const ARTIFACT_VERB: Record<string, string> = {
  plan: '무엇을 만들지 정리했어요',
  design: '화면을 어떻게 만들지 그렸어요',
  diff: '실제로 만들었어요',
  review: '만든 걸 검토했어요',
  direction: '원하던 방향이 맞는지 봤어요',
  rework: '지적받은 곳을 고쳤어요',
  'test-result': '잘 되는지 하나씩 확인했어요',
};

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}

function summaryOf(a: Artifact): string {
  return (a.payload as { summary?: string } | null)?.summary ?? '';
}

/**
 * The team's live conversation: every artifact an agent produces becomes a
 * message (real content — the agent's own summary + what it changed), merged
 * chronologically with system lines (sleep/wake/errors) from the activity feed.
 */
export function TeamChat() {
  const artifacts = useRunStore((s) => s.artifacts);
  const log = useRunStore((s) => s.activityLog);
  const stages = useRunStore((s) => s.stages);
  const [openId, setOpenId] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const items: ChatItem[] = useMemo(
    () =>
      [
        ...artifacts.map((a) => ({ kind: 'agent' as const, id: a.id, at: a.createdAt, artifact: a })),
        ...log.map((l) => ({ kind: 'system' as const, id: l.id, at: l.at, icon: l.icon, text: l.text })),
      ].sort((a, b) => a.at.localeCompare(b.at)),
    [artifacts, log],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length]);

  /** Who this hand-off goes to (the next stage in the pipeline), if any. */
  function nextRole(producedBy: string): string | null {
    const i = stages.findIndex((s) => s.stage === producedBy);
    if (i === -1 || i + 1 >= stages.length) return null;
    return roleKo(stages[i + 1].stage);
  }

  return (
    <section className="panel flex h-full min-h-[340px] flex-col">
      <div className="border-b border-white/[0.06] px-5 py-3">
        <h2 className="h-label">팀 대화</h2>
      </div>

      {items.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 text-center text-xs leading-relaxed text-slate-500">
          일이 시작되면 팀원들이 주고받는
          <br />
          이야기가 여기에 바로바로 올라와요.
        </div>
      ) : (
        <div ref={scrollRef} className="flex flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3">
          {items.map((item) =>
            item.kind === 'system' ? (
              <div key={item.id} className="flex items-center justify-center gap-1.5 py-0.5">
                <span className="text-[11px]">{item.icon}</span>
                <span className="text-[11px] text-slate-500">{item.text}</span>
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
  const diff = artifact.type === 'diff' ? (artifact.payload as DiffPayload) : null;

  return (
    <div className="flex gap-2.5">
      <span
        className="mt-1 h-6 w-6 shrink-0 rounded-full"
        style={{ backgroundColor: persona?.colors.shirt ?? '#475569' }}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5">
          <span className="text-[12px] font-medium text-slate-200" title={persona?.job}>
            {persona?.role ?? artifact.producedBy}
          </span>
          {to && <span className="text-[10px] text-slate-500">→ {to}</span>}
          <span className="ml-auto text-[10px] tabular-nums text-slate-600">{timeLabel(artifact.createdAt)}</span>
        </div>

        <div className="mt-1 rounded-xl rounded-tl-sm border border-white/[0.06] bg-white/[0.03] px-3 py-2">
          <p className="text-[10px] text-slate-500">{ARTIFACT_VERB[artifact.type] ?? artifact.type}</p>
          <p className="mt-0.5 whitespace-pre-wrap text-[13px] leading-snug text-slate-200">
            {summary || '(내용 없음)'}
          </p>

          {diff && diff.filesChanged.length > 0 && (
            <p className="mt-1.5 text-[11px] text-slate-500">파일 {diff.filesChanged.length}개를 고쳤어요</p>
          )}

          <button type="button" className="mt-1.5 text-[10px] text-slate-500 hover:text-slate-300" onClick={onToggle}>
            {open ? '자세히 접기 ▴' : '자세히 보기 ▾'}
          </button>

          {open && (
            <div className="mt-2 border-t border-white/[0.06] pt-2">
              {diff ? (
                <>
                  {/* The base/commit hashes used to sit here. They mean nothing
                      to a non-developer, and the file list already answers
                      "what changed?" — so only the file list stays. */}
                  {diff.filesChanged.length > 0 && (
                    <>
                      <p className="text-[10px] text-slate-500">고친 파일</p>
                      <ul className="mt-1 font-mono text-[10px] text-slate-400">
                        {diff.filesChanged.map((f) => (
                          <li key={f}>· {f}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {diff.patch && (
                    <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-black/30 p-2 text-[10px] leading-snug text-slate-400">
                      {diff.patch}
                    </pre>
                  )}
                </>
              ) : (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap text-[11px] text-slate-400">
                  {summary}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
