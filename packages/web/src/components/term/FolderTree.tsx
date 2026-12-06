import { useMemo } from 'react';
import { useRunStore } from '../../store/runStore';
import { folderSummaries, type FolderSummary } from '../taskQueue/taskQueueModel';

/** The counts worth a glance, as TUI glyphs. Zero counts are left out. */
function Badges({ f }: { f: FolderSummary }) {
  const parts: { text: string; color: string; title: string }[] = [];
  if (f.review) parts.push({ text: `!${f.review}`, color: 'var(--warn)', title: `봐주세요 ${f.review}` });
  if (f.failed) parts.push({ text: `✕${f.failed}`, color: 'var(--danger)', title: `실패 ${f.failed}` });
  if (f.running) parts.push({ text: `●${f.running}`, color: 'var(--accent)', title: `진행 중 ${f.running}` });
  if (f.held) parts.push({ text: `‖${f.held}`, color: 'var(--warn)', title: `앞 작업 때문에 보류 ${f.held}` });
  if (f.waiting - f.held > 0)
    parts.push({ text: `·${f.waiting - f.held}`, color: 'var(--text-3)', title: `대기 ${f.waiting - f.held}` });
  if (parts.length === 0 && f.done) parts.push({ text: '✓', color: 'var(--ok)', title: `끝낸 일 ${f.done}` });
  return (
    <span className="nums flex shrink-0 items-center gap-1.5 text-[12px]">
      {parts.map((p) => (
        <span key={p.text} style={{ color: p.color }} title={p.title}>
          {p.text}
        </span>
      ))}
    </span>
  );
}

/**
 * The project list on the left (M54). Each folder shows what its tasks are
 * doing in TUI glyphs, folders that need the owner float to the top, and a
 * click narrows the queue to that folder — click again (or 전체) to clear.
 */
export function FolderTree() {
  const tasks = useRunStore((s) => s.tasks);
  const blocked = useRunStore((s) => s.blockedTaskIds);
  const folder = useRunStore((s) => s.folderFilter);
  const setFolder = useRunStore((s) => s.setFolderFilter);

  const folders = useMemo(() => folderSummaries(tasks, blocked), [tasks, blocked]);
  // A filter on a folder that no longer has tasks would hide everything.
  const active = folder && folders.some((f) => f.path === folder) ? folder : null;

  return (
    <nav aria-label="폴더" className="panel flex flex-col">
      <div className="panel-head">
        <h2 className="h-title">폴더</h2>
        <span className="nums text-[12px]" style={{ color: 'var(--text-3)' }}>
          {folders.length}
        </span>
      </div>
      <ul className="flex flex-col py-1">
        <li>
          <button
            type="button"
            className="tree-row"
            aria-pressed={active === null}
            onClick={() => setFolder(null)}
          >
            <span aria-hidden="true" style={{ color: 'var(--text-3)' }}>
              {active === null ? '▾' : '▸'}
            </span>
            <span className="min-w-0 flex-1 truncate">전체</span>
            <span className="nums text-[12px]" style={{ color: 'var(--text-3)' }}>
              {tasks.length}
            </span>
          </button>
        </li>
        {folders.map((f) => (
          <li key={f.path}>
            <button
              type="button"
              className="tree-row"
              aria-pressed={active === f.path}
              title={f.path}
              onClick={() => setFolder(active === f.path ? null : f.path)}
            >
              <span aria-hidden="true" style={{ color: 'var(--text-4)' }}>
                {active === f.path ? '▾' : '▸'}
              </span>
              <span className="min-w-0 flex-1 truncate" style={{ color: f.needsMe ? 'var(--text-1)' : undefined }}>
                {f.name}
              </span>
              <Badges f={f} />
            </button>
          </li>
        ))}
        {folders.length === 0 && (
          <li className="px-4 py-3 text-[12px]" style={{ color: 'var(--text-3)' }}>
            아직 맡긴 폴더가 없어요
          </li>
        )}
      </ul>
      <p
        className="px-4 py-2 text-[11.5px] leading-relaxed"
        style={{ color: 'var(--text-3)', borderTop: '1px solid var(--line)' }}
      >
        <span style={{ color: 'var(--warn)' }}>!</span> 봐주세요 <span style={{ color: 'var(--danger)' }}>✕</span> 실패{' '}
        <span style={{ color: 'var(--accent)' }}>●</span> 진행 <span style={{ color: 'var(--warn)' }}>‖</span> 보류 · 대기{' '}
        <span style={{ color: 'var(--ok)' }}>✓</span> 끝
      </p>
    </nav>
  );
}
