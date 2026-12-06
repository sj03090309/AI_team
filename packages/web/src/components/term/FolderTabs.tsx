import { useMemo } from 'react';
import { useRunStore } from '../../store/runStore';
import { folderSummaries } from '../taskQueue/taskQueueModel';
import { folderLabels, folderMarks, type FolderMark } from '../taskQueue/queueGroups';
import { useFolderSettings } from './FolderSettingsDialog';

const TONE_COLOR: Record<FolderMark['tone'], string> = {
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  accent: 'var(--accent)',
  ok: 'var(--ok)',
  muted: 'var(--text-3)',
};

/**
 * One row of folder tabs under the status line: 전체, then every folder with
 * what its tasks are doing in glyphs (the words are in each mark's tooltip).
 * A click narrows the list to that folder; a second click — or 전체 — clears.
 */
export function FolderTabs() {
  const tasks = useRunStore((s) => s.tasks);
  const blocked = useRunStore((s) => s.blockedTaskIds);
  const runs = useRunStore((s) => s.runBriefs);
  const folder = useRunStore((s) => s.folderFilter);
  const setFolder = useRunStore((s) => s.setFolderFilter);

  const folders = useMemo(() => folderSummaries(tasks, blocked, runs), [tasks, blocked, runs]);
  const labels = useMemo(() => folderLabels(folders.map((f) => f.path)), [folders]);
  // A filter on a folder that no longer has tasks would hide everything.
  const active = folder && folders.some((f) => f.path === folder) ? folder : null;

  if (tasks.length === 0) return null;

  return (
    <nav aria-label="폴더" className="flex flex-wrap gap-1 pb-3" style={{ borderBottom: '1px solid var(--line)' }}>
      <button type="button" className="term-tab" aria-pressed={active === null} onClick={() => setFolder(null)}>
        전체 <span className="nums" style={{ color: 'var(--text-3)' }}>{tasks.length}</span>
      </button>
      {folders.map((f) => (
        <button
          key={f.path}
          type="button"
          className="term-tab"
          aria-pressed={active === f.path}
          title={f.path}
          onClick={() => setFolder(active === f.path ? null : f.path)}
        >
          <span className="min-w-0 truncate">{labels.get(f.path) ?? f.name}</span>
          <span className="nums flex shrink-0 items-center gap-2">
            {folderMarks(f).map((m) => (
              <span key={m.text} style={{ color: TONE_COLOR[m.tone] }} title={m.title}>
                <span aria-hidden="true">{m.text}</span>
                <span className="sr-only">{m.title}</span>
              </span>
            ))}
          </span>
        </button>
      ))}
      {active && (
        <button
          type="button"
          className="term-btn term-btn-quiet ml-auto"
          style={{ minHeight: 32 }}
          title="준비 명령 · 테스트 명령 · 규칙 · 화면 캡처"
          onClick={() => useFolderSettings.getState().open(active)}
        >
          <span aria-hidden="true">⚙</span> 폴더 설정
          <span className="sr-only"> — {labels.get(active) ?? active}</span>
        </button>
      )}
    </nav>
  );
}
