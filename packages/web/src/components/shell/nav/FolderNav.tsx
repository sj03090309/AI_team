import { useMemo } from 'react';
import { useRunStore } from '../../../store/runStore';
import type { FolderMark } from '../../taskQueue/queueGroups';
import { useFolderSettings } from '../../term/FolderSettingsDialog';
import { effectiveFolder, folderNavRows } from './navModel';
import './nav.css';

const TONE_COLOR: Record<FolderMark['tone'], string> = {
  warn: 'var(--warn)',
  danger: 'var(--danger)',
  accent: 'var(--accent)',
  ok: 'var(--ok)',
  muted: 'var(--text-3)',
};

/**
 * 폴더 section: 전체, then every folder that has tasks, each with what its
 * tasks are doing in glyphs (the words are read out for screen readers and
 * shown on hover). A click narrows the list to that folder; a second click —
 * or 전체 — clears. The ⚙ opens that folder's settings.
 */
export function FolderNav() {
  const tasks = useRunStore((s) => s.tasks);
  const blocked = useRunStore((s) => s.blockedTaskIds);
  const runs = useRunStore((s) => s.runBriefs);
  const folderFilter = useRunStore((s) => s.folderFilter);
  const setFolder = useRunStore((s) => s.setFolderFilter);

  const folders = useMemo(() => folderNavRows(tasks, blocked, runs), [tasks, blocked, runs]);
  const active = effectiveFolder(tasks, folderFilter);

  if (tasks.length === 0) return null;

  return (
    <section aria-labelledby="nav-folders">
      <h2 id="nav-folders" className="px-3 pb-1 text-[12px] font-bold" style={{ color: 'var(--text-3)' }}>
        폴더
      </h2>
      <ul role="list" className="flex flex-col gap-0.5 max-lg:flex-row max-lg:flex-wrap">
        <li>
          <button
            type="button"
            className="term-tab w-full justify-between max-lg:w-auto"
            aria-pressed={active === null}
            onClick={() => setFolder(null)}
          >
            전체 폴더
          </button>
        </li>
        {folders.map((f) => (
          <li key={f.path} className="nav-folder" data-active={active === f.path}>
            <button
              type="button"
              className="term-tab min-w-0 flex-1 justify-between"
              aria-pressed={active === f.path}
              title={f.path}
              onClick={() => setFolder(active === f.path ? null : f.path)}
            >
              <span className="min-w-0 truncate text-left">{f.label}</span>
              <span className="nums flex shrink-0 items-center gap-1.5 text-[12px]">
                {f.marks.map((m) => (
                  <span key={m.text} style={{ color: TONE_COLOR[m.tone] }} title={m.title}>
                    <span aria-hidden="true">{m.text}</span>
                    <span className="sr-only">{m.title}</span>
                  </span>
                ))}
              </span>
            </button>
            <button
              type="button"
              className="nav-gear"
              aria-label={`${f.label} 폴더 설정`}
              title="준비 명령 · 테스트 명령 · 규칙 · 화면 캡처"
              onClick={() => useFolderSettings.getState().open(f.path)}
            >
              <span aria-hidden="true">⚙</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
