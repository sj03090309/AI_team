import { useState } from 'react';
import type { Artifact } from '@aiteam/shared';
import { personaFor, roleKo } from '../../agents';
import { whenLabel } from '../../format';
import { Markdown } from '../Markdown';
import { ARTIFACT_VERB, artifactSummary, conversationOf, filesChangedCount } from './journeyModel';
import type { Load } from './useLoad';

/**
 * What the team handed to each other during this run — the same reports the
 * team chat shows, filtered to this one task and kept compact: six lines each,
 * "자세히 보기" opens the rest.
 */
export function RunConversation({
  runId,
  artifacts,
  reload,
}: {
  runId: string | null;
  artifacts: Load<Artifact[]>;
  reload: () => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const messages = artifacts.status === 'ready' ? conversationOf(artifacts.data) : [];

  return (
    <section className="panel flex min-w-0 flex-col" aria-labelledby="journey-chat-title">
      <div className="panel-head">
        <h3 id="journey-chat-title" className="h-title">
          팀 대화
        </h3>
        {messages.length > 0 && (
          <span className="nums text-[12.5px]" style={{ color: 'var(--text-3)' }}>
            {messages.length}건
          </span>
        )}
      </div>

      {!runId ? (
        <p className="px-4 py-4 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          아직 시작하지 않은 작업이에요. 팀원이 한 단계를 끝낼 때마다 보고가 여기에 올라와요.
        </p>
      ) : artifacts.status === 'loading' ? (
        <div className="space-y-2 px-4 py-4" aria-busy="true" aria-label="대화를 불러오는 중">
          <div className="skeleton h-4 w-1/3" />
          <div className="skeleton h-12" />
        </div>
      ) : artifacts.status === 'error' ? (
        <div className="px-4 py-4">
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
            팀 대화를 불러오지 못했어요. 다시 불러오기를 눌러 보세요.
          </p>
          <button type="button" className="btn-ghost mt-2 min-h-[40px]" onClick={reload}>
            다시 불러오기
          </button>
        </div>
      ) : messages.length === 0 ? (
        <p className="px-4 py-4 text-[13px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
          아직 주고받은 이야기가 없어요. 첫 단계가 끝나면 그 보고가 여기에 올라와요.
        </p>
      ) : (
        <ul className="max-h-[520px] overflow-y-auto">
          {messages.map((a, i) => (
            <Message
              key={a.id}
              artifact={a}
              first={i === 0}
              open={openId === a.id}
              onToggle={() => setOpenId((v) => (v === a.id ? null : a.id))}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function Message({
  artifact,
  first,
  open,
  onToggle,
}: {
  artifact: Artifact;
  first: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const persona = personaFor(artifact.producedBy);
  const summary = artifactSummary(artifact);
  const files = filesChangedCount(artifact);
  const long = summary.length > 280 || summary.split('\n').length > 6;

  return (
    <li className="px-4 py-3" style={first ? undefined : { borderTop: '1px solid var(--line)' }}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-[13px] font-semibold" style={{ color: persona?.colors.accent ?? 'var(--text-1)' }} title={persona?.job}>
          {roleKo(artifact.producedBy)}
        </span>
        <span className="min-w-0 break-words text-[12.5px]" style={{ color: 'var(--accent-hi)' }}>
          {ARTIFACT_VERB[artifact.type] ?? artifact.type}
        </span>
        <span className="nums ml-auto text-[12.5px]" style={{ color: 'var(--text-3)' }}>
          {whenLabel(artifact.createdAt)}
        </span>
      </div>

      <div
        className={`mt-1.5 break-words text-[13.5px] leading-relaxed ${open ? '' : 'max-h-[9.6rem] overflow-hidden'}`}
        style={{
          color: 'var(--text-2)',
          ...(!open && long
            ? {
                maskImage: 'linear-gradient(to bottom, black 72%, transparent)',
                WebkitMaskImage: 'linear-gradient(to bottom, black 72%, transparent)',
              }
            : {}),
        }}
      >
        {summary ? <Markdown text={summary} /> : <span style={{ color: 'var(--text-3)' }}>(내용 없음)</span>}
      </div>

      {files > 0 && (
        <p className="mt-1.5 text-[12.5px]" style={{ color: 'var(--text-3)' }}>
          파일 {files}개를 고쳤어요
        </p>
      )}

      {long && (
        <button type="button" className="btn-quiet mt-1.5 min-h-[40px]" onClick={onToggle} aria-expanded={open}>
          {open ? '자세히 접기' : '자세히 보기'}
          <span aria-hidden="true" style={{ opacity: 0.7 }}>
            {open ? '▴' : '▾'}
          </span>
        </button>
      )}
    </li>
  );
}
