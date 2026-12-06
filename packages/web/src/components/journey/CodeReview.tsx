import { useEffect, useMemo, useState } from 'react';
import {
  REVIEW_COMMENT_TEXT_MAX,
  REVIEW_COMMENTS_MAX,
  REVIEW_NOTE_MAX,
  type Artifact,
  type ReviewCommentsResponse,
  type Task,
} from '@aiteam/shared';
import { roleKo } from '../../agents';
import { sendReviewComments } from '../../api/client';
import { useReviewStore } from '../../store/reviewStore';
import { useRunStore } from '../../store/runStore';
import { openTask } from '../../store/shellStore';
import { ARTIFACT_VERB, plainError } from './journeyModel';
import {
  DIFF_TONE_STYLE,
  commentKey,
  reviewFilesOf,
  rowTarget,
  toRequestComments,
  type DiffRow,
  type DraftComment,
  type ReviewFile,
  type ReviewPart,
} from './reviewModel';
import type { Load } from './useLoad';

/** Rows drawn per stage's diff of one file; the patch itself is already capped at storage. */
const MAX_ROWS = 1500;
const EMPTY: DraftComment[] = [];

/**
 * Same rule as main.tsx. The demo's story always has newer work queued in
 * every folder, so the newer-task guard would lock the button for good there;
 * the demo answers the request itself and nothing real is queued.
 */
function inDemo(): boolean {
  if (import.meta.env.VITE_DEMO === '1') return true;
  const flag = new URLSearchParams(window.location.search).get('demo');
  return flag !== null && flag !== '0' && flag !== 'false';
}

/**
 * "바뀐 코드" (M56-②): every file the run changed, each diff with the new
 * file's line numbers. Clicking a line (or Enter on it) opens a comment box
 * under it; "코멘트대로 다시 시키기" hands the comments back to the team as a
 * follow-up task. Renders nothing until the run has changed some code.
 */
export function CodeReview({ task, artifacts }: { task: Task; artifacts: Load<Artifact[]> }) {
  const data = artifacts.status === 'ready' ? artifacts.data : null;
  const files = useMemo(() => (data ? reviewFilesOf(data) : []), [data]);
  if (!task.runId || files.length === 0) return null;
  return <Review task={task} runId={task.runId} files={files} />;
}

/**
 * The review for files the caller has already read out of the artifacts — the
 * task pane needs the file count for its tab, so it parses once and passes the
 * files in instead of having this parse them again.
 */
export function CodeReviewFiles({ task, files }: { task: Task; files: ReviewFile[] }) {
  if (!task.runId || files.length === 0) return null;
  return <Review task={task} runId={task.runId} files={files} />;
}

function Review({ task, runId, files }: { task: Task; runId: string; files: ReviewFile[] }) {
  const hydrate = useReviewStore((s) => s.hydrate);
  const save = useReviewStore((s) => s.save);
  const remove = useReviewStore((s) => s.remove);
  const clear = useReviewStore((s) => s.clear);
  const drafts = useReviewStore((s) => s.byRun[runId]) ?? EMPTY;
  const [demo] = useState(inDemo);
  const newer = useRunStore(
    (s) => !demo && s.tasks.some((t) => t.workspacePath === task.workspacePath && t.position > task.position),
  );

  useEffect(() => hydrate(runId), [hydrate, runId]);

  const [open, setOpen] = useState<Set<string>>(() => new Set(files.slice(0, 1).map((f) => f.path)));
  const [editing, setEditing] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ result: ReviewCommentsResponse; count: number } | null>(null);

  const byKey = useMemo(() => new Map(drafts.map((d) => [d.key, d])), [drafts]);
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);

  const finished = task.status === 'completed' || task.status === 'needs-review';
  const blocked = !finished
    ? '작업이 끝나면 코멘트대로 다시 시킬 수 있어요. 코멘트는 지금 남겨 둬도 돼요.'
    : newer
      ? '이 폴더에 더 최근 작업이 있어서, 이 작업에서는 다시 시킬 수 없어요.'
      : null;
  const tooMany = drafts.length > REVIEW_COMMENTS_MAX;
  const canSend = drafts.length > 0 && !blocked && !tooMany && !busy;

  function toggle(path: string) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function editFromList(d: DraftComment) {
    setOpen((prev) => new Set(prev).add(d.file));
    setEditing(d.key);
  }

  async function send() {
    if (!canSend) return;
    setBusy(true);
    setError(null);
    const count = drafts.length;
    try {
      const result = await sendReviewComments(task.id, {
        comments: toRequestComments(drafts),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      clear(runId);
      setEditing(null);
      setNote('');
      setSent({ result, count });
      void useRunStore.getState().loadTasks();
    } catch (err) {
      setError(plainError(err instanceof Error ? err.message : null));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel min-w-0" aria-labelledby="journey-review-title">
      <div className="panel-head">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <h3 id="journey-review-title" className="h-title">
            바뀐 코드
          </h3>
          <span className="nums text-[13px]" style={{ color: 'var(--text-3)' }}>
            파일 {files.length}개 · <span style={{ color: 'var(--ok)' }}>+{added}</span>{' '}
            <span style={{ color: 'var(--danger)' }}>−{removed}</span>
          </span>
        </div>
        <span className="chip nums shrink-0" aria-live="polite">
          코멘트 {drafts.length}개
        </span>
      </div>

      <p className="px-4 pt-3 text-[13px] leading-relaxed" style={{ color: 'var(--text-2)' }}>
        고치고 싶은 줄을 누르면 그 아래에 코멘트를 남길 수 있어요. 다 남겼으면 맨 아래 버튼으로 팀에게 다시 맡기세요.
      </p>

      <ul className="flex flex-col gap-2 px-4 py-3">
        {files.map((f) => (
          <FileBlock
            key={f.path}
            file={f}
            open={open.has(f.path)}
            onToggle={() => toggle(f.path)}
            byKey={byKey}
            commentCount={drafts.filter((d) => d.file === f.path).length}
            editing={editing}
            setEditing={setEditing}
            onSave={(d) => save(runId, d)}
            onRemove={(key) => remove(runId, key)}
          />
        ))}
      </ul>

      <div className="flex flex-col gap-3 px-4 pb-4 pt-1" style={{ borderTop: '1px solid var(--line)' }}>
        {drafts.length > 0 && (
          <div className="pt-3">
            <p className="h-label">남긴 코멘트 {drafts.length}개</p>
            <ul className="mt-1.5 flex flex-col gap-1">
              {drafts.map((d) => (
                <li key={d.key} className="flex min-w-0 items-start gap-2 text-[13px]">
                  <span className="shrink-0 font-mono" style={{ color: 'var(--accent-hi)' }} title={d.file}>
                    {shortPath(d.file)}:{d.line}
                    {d.side === 'old' ? ' (지운 줄)' : ''}
                  </span>
                  <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-2)' }} title={d.text}>
                    {d.text}
                  </span>
                  <button type="button" className="term-btn term-btn-quiet shrink-0" style={{ minHeight: 36 }} onClick={() => editFromList(d)}>
                    고치기
                  </button>
                  <button
                    type="button"
                    className="term-btn term-btn-quiet shrink-0"
                    style={{ minHeight: 36 }}
                    onClick={() => remove(runId, d.key)}
                    aria-label={`${d.file} ${d.line}번째 줄 코멘트 지우기`}
                  >
                    지우기
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className={drafts.length > 0 ? '' : 'pt-3'}>
          <label className="h-label" htmlFor="journey-review-note">
            팀에 덧붙일 말 <span style={{ color: 'var(--text-3)' }}>(없어도 돼요)</span>
          </label>
          <textarea
            id="journey-review-note"
            className="field mt-1.5 min-h-[56px] w-full resize-y"
            placeholder="예) 전체적으로 변수 이름을 더 쉽게 바꿔 주세요."
            value={note}
            maxLength={REVIEW_NOTE_MAX}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <button
            type="button"
            className="term-btn term-btn-primary"
            onClick={() => void send()}
            disabled={!canSend}
            title={drafts.length === 0 ? '줄을 눌러 코멘트를 하나 이상 남겨 주세요' : (blocked ?? undefined)}
          >
            {busy ? '보내는 중…' : `코멘트대로 다시 시키기${drafts.length > 0 ? ` (${drafts.length})` : ''}`}
          </button>
          <span className="text-[13px] leading-snug" style={{ color: tooMany ? 'var(--danger)' : 'var(--text-3)' }}>
            {tooMany
              ? `코멘트는 한 번에 ${REVIEW_COMMENTS_MAX}개까지 보낼 수 있어요. 몇 개를 지워 주세요.`
              : blocked
                ? blocked
                : drafts.length === 0
                  ? '줄을 눌러 코멘트를 하나 이상 남겨 주세요.'
                  : task.status === 'needs-review'
                    ? '보내면 이 작업은 "이대로 끝난 걸로" 표시되고, 코멘트를 담은 새 작업이 줄을 서요.'
                    : '코멘트를 담은 새 작업이 이 폴더 작업 목록 맨 뒤에 줄을 서요.'}
          </span>
        </div>

        <div aria-live="polite">
          {error && (
            <p className="break-words text-[13px] leading-relaxed" style={{ color: 'var(--danger)' }} role="alert">
              <span aria-hidden="true" className="mr-2 font-bold">
                ✕
              </span>
              {error}
            </p>
          )}
          {sent && <Sent result={sent.result} count={sent.count} demo={demo} />}
        </div>
      </div>
    </section>
  );
}

function Sent({ result, count, demo }: { result: ReviewCommentsResponse; count: number; demo: boolean }) {
  return (
    <div className="anim-rise flex flex-col gap-1.5 text-[13px] leading-relaxed" role="status">
      <p style={{ color: 'var(--ok)' }}>
        <span aria-hidden="true" className="mr-2 font-bold">
          ✓
        </span>
        다시 맡겼어요. 코멘트 {count}개를 담은 새 작업이 줄을 섰어요.
        {result.acceptedParent ? ' 이 작업은 검토를 끝낸 걸로 표시했어요.' : ''}
        {demo ? ' (데모에서는 실제로 맡기지 않아요.)' : ''}
      </p>
      {result.publishError && <p style={{ color: 'var(--warn)' }}>{result.publishError}</p>}
      <button type="button" className="term-btn self-start" onClick={() => openTask(result.task.id)}>
        새 작업 보기 <span aria-hidden="true">→</span>
      </button>
    </div>
  );
}

function shortPath(path: string): string {
  const parts = path.split('/');
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}

const CHANGE_LABEL: Record<string, string> = { added: '새 파일', deleted: '지운 파일', renamed: '이름 바뀜' };

function FileBlock({
  file,
  open,
  onToggle,
  byKey,
  commentCount,
  editing,
  setEditing,
  onSave,
  onRemove,
}: {
  file: ReviewFile;
  open: boolean;
  onToggle: () => void;
  byKey: Map<string, DraftComment>;
  commentCount: number;
  editing: string | null;
  setEditing: (key: string | null) => void;
  onSave: (d: DraftComment) => void;
  onRemove: (key: string) => void;
}) {
  const change = file.parts.map((p) => p.diff?.change).find((c) => c && c !== 'modified');
  return (
    <li style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'var(--surface-1)' }}>
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-[13px]"
        style={{ minHeight: 40 }}
        onClick={onToggle}
        aria-expanded={open}
      >
        <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
          {open ? '▾' : '▸'}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono" style={{ color: 'var(--text-1)' }} title={file.path}>
          {file.path}
        </span>
        {change && (
          <span className="shrink-0 text-[13px]" style={{ color: 'var(--text-3)' }}>
            {CHANGE_LABEL[change]}
          </span>
        )}
        {commentCount > 0 && (
          <span className="shrink-0 text-[13px]" style={{ color: 'var(--accent-hi)' }}>
            코멘트 {commentCount}
          </span>
        )}
        <span className="nums shrink-0 text-[13px]">
          <span style={{ color: 'var(--ok)' }}>+{file.added}</span>{' '}
          <span style={{ color: 'var(--danger)' }}>−{file.removed}</span>
        </span>
      </button>

      {open && (
        <div className="flex flex-col gap-2 px-2 pb-2">
          {file.parts.map((part, i) => (
            <div key={`${part.artifactId}-${i}`}>
              {file.parts.length > 1 && (
                <p className="px-1 pb-1 text-[13px]" style={{ color: 'var(--text-3)' }}>
                  {i + 1}차 · {roleKo(part.producedBy)} — {ARTIFACT_VERB[part.type] ?? part.type}
                </p>
              )}
              <PartDiff
                part={part}
                path={file.path}
                commentable={file.commentable}
                byKey={byKey}
                editing={editing}
                setEditing={setEditing}
                onSave={onSave}
                onRemove={onRemove}
              />
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function PartDiff({
  part,
  path,
  commentable,
  byKey,
  editing,
  setEditing,
  onSave,
  onRemove,
}: {
  part: ReviewPart;
  path: string;
  commentable: boolean;
  byKey: Map<string, DraftComment>;
  editing: string | null;
  setEditing: (key: string | null) => void;
  onSave: (d: DraftComment) => void;
  onRemove: (key: string) => void;
}) {
  const diff = part.diff;
  if (!diff || diff.rows.length === 0) {
    return (
      <p className="px-1 py-1 text-[13px]" style={{ color: 'var(--text-3)' }}>
        {diff?.binary
          ? '그림 같은 파일이라 내용을 글로 보여 드릴 수 없어요.'
          : '변경이 너무 커서 이 파일의 내용은 저장하지 않았어요. 파일 이름만 남아 있어요.'}
      </p>
    );
  }

  const rows = diff.rows.slice(0, MAX_ROWS);
  return (
    <div
      className="overflow-x-auto font-mono text-[13px] leading-[1.6]"
      style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--line)', background: 'var(--bg)' }}
    >
      <div className="w-max min-w-full py-1">
        {rows.map((row, i) => {
          const target = rowTarget(row);
          if (!target) return <PlainRow key={i} row={row} />;
          const key = commentKey(part.artifactId, path, target.side, target.line);
          const draft = byKey.get(key);
          const isEditing = editing === key;
          const base = { key, artifactId: part.artifactId, file: path, line: target.line, side: target.side, lineText: row.text };
          return (
            <div key={i}>
              <CodeRow
                row={row}
                interactive={commentable}
                hasComment={!!draft}
                active={isEditing}
                label={`${target.line}번째 줄${target.side === 'old' ? ' (지운 줄)' : ''}`}
                onActivate={() => setEditing(isEditing ? null : key)}
              />
              {isEditing ? (
                <CommentEditor
                  initial={draft?.text ?? ''}
                  where={`${path}:${target.line}${target.side === 'old' ? ' (지운 줄)' : ''}`}
                  onSave={(text) => {
                    onSave({ ...base, text });
                    setEditing(null);
                  }}
                  onCancel={() => setEditing(null)}
                  onRemove={
                    draft
                      ? () => {
                          onRemove(key);
                          setEditing(null);
                        }
                      : undefined
                  }
                />
              ) : draft ? (
                <CommentBubble
                  text={draft.text}
                  onEdit={() => setEditing(key)}
                  onRemove={() => onRemove(key)}
                />
              ) : null}
            </div>
          );
        })}
        {diff.rows.length > rows.length && (
          <div className="px-3" style={{ color: 'var(--text-4)' }}>
            … {diff.rows.length - rows.length}줄 더 있어요
          </div>
        )}
      </div>
    </div>
  );
}

const SIGN: Record<string, string> = { add: '+', del: '-', ctx: ' ' };

/** Hunk headers and "\ No newline" notes: shown, not commentable. */
function PlainRow({ row }: { row: DiffRow }) {
  return (
    <div
      className="whitespace-pre px-3"
      style={{ ...DIFF_TONE_STYLE[row.kind === 'hunk' ? 'hunk' : 'note'], ...(row.kind === 'hunk' ? { marginTop: 4 } : {}) }}
    >
      {row.text || ' '}
    </div>
  );
}

function CodeRow({
  row,
  interactive,
  hasComment,
  active,
  label,
  onActivate,
}: {
  row: DiffRow;
  interactive: boolean;
  hasComment: boolean;
  active: boolean;
  label: string;
  onActivate: () => void;
}) {
  const tone = DIFF_TONE_STYLE[row.kind === 'add' ? 'add' : row.kind === 'del' ? 'del' : 'ctx'];
  const content = (
    <>
      <span
        className="nums inline-block w-[5ch] shrink-0 select-none pr-2 text-right"
        style={{ color: hasComment || active ? 'var(--accent-hi)' : 'var(--text-4)' }}
        aria-hidden="true"
      >
        {row.newLine ?? ''}
      </span>
      <span className="inline-block w-[2ch] shrink-0 select-none" aria-hidden="true">
        {hasComment ? '●' : SIGN[row.kind]}
      </span>
      <span className="whitespace-pre pr-3">{row.text || ' '}</span>
    </>
  );
  if (!interactive) {
    return (
      <div className="flex" style={tone}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      className="flex w-full text-left hover:shadow-[inset_2px_0_0_var(--accent)] focus-visible:shadow-[inset_2px_0_0_var(--accent)]"
      style={{ ...tone, ...(active ? { boxShadow: 'inset 2px 0 0 var(--accent)' } : {}) }}
      onClick={onActivate}
      aria-expanded={active}
      aria-label={`${label}: ${row.text.trim() || '빈 줄'} — ${hasComment ? '코멘트 고치기' : '코멘트 남기기'}`}
      title={hasComment ? '눌러서 코멘트 고치기' : '눌러서 코멘트 남기기'}
    >
      {content}
    </button>
  );
}

/** Kept in view while the diff scrolls sideways: sticky to the left edge, never wider than the screen. */
const BOX_CLASS = 'sticky left-0 my-1 ml-[7ch] w-[min(560px,calc(100vw-7rem))] font-sans';

function CommentBubble({ text, onEdit, onRemove }: { text: string; onEdit: () => void; onRemove: () => void }) {
  return (
    <div
      className={`${BOX_CLASS} px-3 py-2 text-[13px] leading-relaxed`}
      style={{ borderRadius: 'var(--r-sm)', border: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)', background: 'var(--surface-2)' }}
    >
      <p className="whitespace-pre-wrap break-words" style={{ color: 'var(--text-1)' }}>
        {text}
      </p>
      <div className="mt-1 flex gap-1">
        <button type="button" className="term-btn term-btn-quiet" style={{ minHeight: 36 }} onClick={onEdit}>
          고치기
        </button>
        <button type="button" className="term-btn term-btn-quiet" style={{ minHeight: 36 }} onClick={onRemove}>
          지우기
        </button>
      </div>
    </div>
  );
}

function CommentEditor({
  initial,
  where,
  onSave,
  onCancel,
  onRemove,
}: {
  initial: string;
  where: string;
  onSave: (text: string) => void;
  onCancel: () => void;
  onRemove?: () => void;
}) {
  const [text, setText] = useState(initial);
  const empty = !text.trim();
  return (
    <div
      className={`${BOX_CLASS} p-2`}
      style={{ borderRadius: 'var(--r-sm)', border: '1px solid var(--accent)', background: 'var(--surface-2)' }}
    >
      <textarea
        className="field min-h-[64px] w-full resize-y text-[13px]"
        aria-label={`${where} 코멘트`}
        placeholder="이 줄을 어떻게 바꾸면 좋을까요?  (⌘/Ctrl + Enter로 저장)"
        value={text}
        maxLength={REVIEW_COMMENT_TEXT_MAX}
        autoFocus
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !empty) {
            e.preventDefault();
            onSave(text);
          }
        }}
      />
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <button type="button" className="term-btn term-btn-primary" style={{ minHeight: 36 }} onClick={() => onSave(text)} disabled={empty}>
          저장
        </button>
        <button type="button" className="term-btn term-btn-quiet" style={{ minHeight: 36 }} onClick={onCancel}>
          취소
        </button>
        {onRemove && (
          <button type="button" className="term-btn term-btn-quiet" style={{ minHeight: 36 }} onClick={onRemove}>
            지우기
          </button>
        )}
        {text.length > REVIEW_COMMENT_TEXT_MAX * 0.8 && (
          <span className="nums ml-auto text-[13px]" style={{ color: 'var(--text-3)' }}>
            {text.length}/{REVIEW_COMMENT_TEXT_MAX}
          </span>
        )}
      </div>
    </div>
  );
}
