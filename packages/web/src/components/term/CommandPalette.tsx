import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useRunStore } from '../../store/runStore';
import { useJourneyStore } from '../../store/journeyStore';
import { groupRows, folderLabels } from '../taskQueue/queueGroups';
import { useQueueRows } from '../taskQueue/useQueueRows';
import { folderSummaries } from '../taskQueue/taskQueueModel';
import { rankPalette, type PaletteItem } from './paletteModel';
import { MORE_PANELS, useTermUi, type MorePanel } from './termUiStore';
import { FolderSettingsDialog, useFolderSettings } from './FolderSettingsDialog';

const KIND_LABEL: Record<PaletteItem['kind'], string> = { task: '작업', folder: '폴더', command: '명령' };

const ALL_FOLDERS = '__all__';
const FOLDER_SETTINGS_PREFIX = 'folder-settings:';

/** Focuses the new-task line, wherever it is on the page. */
function focusComposer(): void {
  const el = document.getElementById('task-composer-input');
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.focus();
    el.scrollIntoView({ block: 'nearest' });
  }
}

/**
 * ⌘K / Ctrl+K (and "/"): one box that finds a task (and opens its journey), a
 * folder (and narrows the list to it) or a command. It is mounted once; the
 * dialog itself exists only while open, so every opening starts empty.
 */
export function CommandPalette() {
  const open = useTermUi((s) => s.paletteOpen);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return;
      e.preventDefault();
      const { paletteOpen, setPaletteOpen } = useTermUi.getState();
      setPaletteOpen(!paletteOpen);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      {open && <PaletteDialog />}
      <FolderSettingsDialog />
    </>
  );
}

function PaletteDialog() {
  const setPaletteOpen = useTermUi((s) => s.setPaletteOpen);
  const doneOpen = useTermUi((s) => s.doneOpen);
  const tasks = useRunStore((s) => s.tasks);
  const blocked = useRunStore((s) => s.blockedTaskIds);
  const runs = useRunStore((s) => s.runBriefs);
  const rows = useQueueRows();

  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Give the keyboard back to whatever had it when the palette closes.
  useEffect(() => {
    const before = document.activeElement;
    inputRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement && document.contains(before)) before.focus();
    };
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const commands: PaletteItem[] = [
      { id: 'new', kind: 'command', label: '새 작업', hint: 'n · 입력줄로 가요', keywords: '만들기 추가 맡기기' },
      {
        id: 'done',
        kind: 'command',
        label: doneOpen ? '끝난 것 접기' : '끝난 것 펼치기',
        hint: '끝남 목록',
        keywords: '완료 지난',
      },
      ...MORE_PANELS.map((p) => ({
        id: `more:${p.key}`,
        kind: 'command' as const,
        label: `${p.label} 열기`,
        hint: '더 보기',
        keywords: p.label,
      })),
    ];
    const summaries = folderSummaries(tasks, blocked, runs);
    const labels = folderLabels(summaries.map((f) => f.path));
    const folders: PaletteItem[] = [
      { id: ALL_FOLDERS, kind: 'folder', label: '전체 폴더', hint: '거르기 풀기', keywords: '모두 전체' },
      ...summaries.map((f) => ({
        id: f.path,
        kind: 'folder' as const,
        label: labels.get(f.path) ?? f.name,
        hint: '이 폴더만 보기',
        keywords: f.path,
      })),
    ];
    // M56 ⑨: each folder's settings, right after the folders themselves.
    const folderSettings: PaletteItem[] = summaries.map((f) => ({
      id: `${FOLDER_SETTINGS_PREFIX}${f.path}`,
      kind: 'command' as const,
      label: `${labels.get(f.path) ?? f.name} 폴더 설정`,
      hint: '준비 · 테스트 · 규칙 · 캡처',
      keywords: `설정 준비 명령 테스트 규칙 미리보기 화면 캡처 settings ${f.path}`,
    }));
    const taskItems: PaletteItem[] = groupRows(rows, null, true)
      .flatMap((g) => g.rows)
      .map(({ task, state }) => {
        const folder = task.workspacePath.split('/').filter(Boolean).pop() ?? task.workspacePath;
        return {
          id: task.id,
          kind: 'task' as const,
          label: task.title || task.prompt.replace(/\s+/g, ' ').trim(),
          hint: `${folder} · ${state}`,
          keywords: task.prompt.slice(0, 400),
        };
      });
    return [...commands, ...folders, ...folderSettings, ...taskItems];
  }, [tasks, blocked, runs, rows, doneOpen]);

  const results = useMemo(() => rankPalette(items, query), [items, query]);
  const current = Math.min(active, Math.max(0, results.length - 1));

  useEffect(() => {
    listRef.current?.children[current]?.scrollIntoView({ block: 'nearest' });
  }, [current, results]);

  function close() {
    setPaletteOpen(false);
  }

  function choose(item: PaletteItem) {
    close();
    if (item.kind === 'task') {
      useJourneyStore.getState().open(item.id);
    } else if (item.kind === 'folder') {
      useRunStore.getState().setFolderFilter(item.id === ALL_FOLDERS ? null : item.id);
    } else if (item.id === 'new') {
      // After the dialog has gone, or the focus it hands back would win.
      setTimeout(focusComposer, 0);
    } else if (item.id === 'done') {
      useTermUi.getState().setDoneOpen(!doneOpen);
    } else if (item.id.startsWith(FOLDER_SETTINGS_PREFIX)) {
      useFolderSettings.getState().open(item.id.slice(FOLDER_SETTINGS_PREFIX.length));
    } else if (item.id.startsWith('more:')) {
      useTermUi.getState().setMorePanel(item.id.slice(5) as MorePanel);
    }
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + results.length) % results.length);
    } else if (e.key === 'Enter') {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const item = results[current];
      if (item) choose(item);
    } else if (e.key === 'Tab') {
      // Focus stays inside the box: tab walks its own controls and wraps.
      const els = dialogRef.current?.querySelectorAll<HTMLElement>('input, button');
      if (!els || els.length === 0) return;
      const first = els[0];
      const last = els[els.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[10vh]"
      style={{ background: 'rgba(5, 8, 9, 0.66)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="명령 찾기"
        className="panel anim-rise flex max-h-[70vh] w-full max-w-[640px] flex-col overflow-hidden"
        style={{ boxShadow: 'var(--elev-2)' }}
        onKeyDown={onKeyDown}
      >
        <div className="flex items-center gap-2 px-3 py-2" style={{ borderBottom: '1px solid var(--line)' }}>
          <span aria-hidden="true" className="font-bold" style={{ color: 'var(--accent)' }}>
            &gt;
          </span>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={results.length > 0 ? `palette-opt-${current}` : undefined}
            aria-autocomplete="list"
            aria-label="작업, 폴더, 명령 찾기"
            autoComplete="off"
            spellCheck={false}
            className="min-h-[36px] min-w-0 flex-1 bg-transparent text-[14px] outline-none"
            style={{ color: 'var(--text-1)' }}
            placeholder="작업 · 폴더 · 명령 찾기"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
          />
          <button type="button" className="term-btn shrink-0" onClick={close}>
            <kbd className="kbd">esc</kbd> 닫기
          </button>
        </div>

        {results.length === 0 ? (
          <p className="px-4 py-6 text-[13px]" style={{ color: 'var(--text-3)' }}>
            맞는 게 없어요. 다른 말로 찾아보세요.
          </p>
        ) : (
          <ul id="palette-list" ref={listRef} role="listbox" aria-label="찾은 것" className="overflow-y-auto py-1">
            {results.map((item, i) => (
              <li
                key={`${item.kind}:${item.id}`}
                id={`palette-opt-${i}`}
                role="option"
                aria-selected={i === current}
                className="flex min-h-[40px] cursor-pointer items-center gap-3 px-3"
                style={{
                  background: i === current ? 'var(--surface-3)' : undefined,
                  boxShadow: i === current ? 'inset 2px 0 0 var(--accent)' : undefined,
                }}
                onMouseMove={() => setActive(i)}
                onClick={() => choose(item)}
              >
                <span className="w-9 shrink-0 text-[12px]" style={{ color: 'var(--text-3)' }}>
                  {KIND_LABEL[item.kind]}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-[13px]"
                  style={{ color: 'var(--text-1)' }}
                  title={item.label}
                >
                  {item.label}
                </span>
                {item.hint && (
                  <span className="max-w-[45%] shrink-0 truncate text-[12px]" style={{ color: 'var(--text-3)' }}>
                    {item.hint}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}

        <p className="sr-only" aria-live="polite">
          {results.length}개를 찾았어요
        </p>
        <p
          className="flex flex-wrap gap-x-4 gap-y-1 px-3 py-2 text-[12px]"
          style={{ borderTop: '1px solid var(--line)', color: 'var(--text-3)' }}
        >
          <span>
            <kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> 고르기
          </span>
          <span>
            <kbd className="kbd">enter</kbd> 열기
          </span>
        </p>
      </div>
    </div>
  );
}
