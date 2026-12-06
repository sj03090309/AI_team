import { useRef } from 'react';
import type { WorkspaceOptions } from '../../api/client';
import { MANUAL } from './taskQueueModel';
import type { WorkspaceLoadState } from './useWorkspaceChoice';

/** "어느 폴더에 만들까요?" — the project list, or a typed path when the list can't help. */
export function WorkspacePicker({
  workspacePath,
  setWorkspacePath,
  workspaces,
  workspaceLoadState,
  manualPath,
  setManualPath,
  submitting,
  compact = false,
}: {
  workspacePath: string;
  setWorkspacePath: (path: string) => void;
  workspaces: WorkspaceOptions;
  workspaceLoadState: WorkspaceLoadState;
  manualPath: boolean;
  setManualPath: (manual: boolean) => void;
  submitting: boolean;
  /** One-line composer (M55): the label is read aloud but not drawn, and the field is small. */
  compact?: boolean;
}) {
  const fieldClass = compact ? 'field field-sm w-auto min-w-0 max-w-[240px] flex-1' : 'field min-w-0';
  /** Set when the owner picks "직접 입력" — only then does the typed path take the cursor. */
  const focusPath = useRef(false);
  return (
    <>
      <div className={compact ? 'flex min-w-0 items-center gap-2' : 'flex min-w-0 flex-col gap-2'}>
        <label className={compact ? 'sr-only' : 'h-label'} htmlFor="workspace-select">
          {compact ? '어느 폴더에 맡길까요?' : '어느 폴더에 만들까요?'}
        </label>

        {manualPath ? (
          <input
            ref={(el) => {
              if (el && focusPath.current) {
                focusPath.current = false;
                el.focus();
              }
            }}
            id="workspace-select"
            className={`${fieldClass} font-mono text-[13px]`}
            placeholder="폴더 주소를 붙여넣어 주세요 (예: /Users/이름/projects/myapp)"
            value={workspacePath}
            onChange={(e) => setWorkspacePath(e.target.value)}
            disabled={submitting}
          />
        ) : (
          <select
            id="workspace-select"
            className={fieldClass}
            value={workspacePath}
            onChange={(e) => {
              if (e.target.value === MANUAL) {
                focusPath.current = true;
                setManualPath(true);
                setWorkspacePath('');
                return;
              }
              setWorkspacePath(e.target.value);
            }}
            disabled={submitting}
          >
            {workspaces.recent.length === 0 && workspaces.discovered.length === 0 && (
              <option value="">{workspaceLoadState === 'loading' ? '프로젝트를 찾는 중…' : '프로젝트가 없어요 · 직접 입력을 선택하세요'}</option>
            )}
            {workspaces.recent.length > 0 && (
              <optgroup label="최근 사용">
                {workspaces.recent.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.name} — {w.display}
                  </option>
                ))}
              </optgroup>
            )}
            {workspaces.discovered.length > 0 && (
              <optgroup label="내 프로젝트">
                {workspaces.discovered.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.name} — {w.display}
                  </option>
                ))}
              </optgroup>
            )}
            <option value={MANUAL}>목록에 없어요 (직접 입력)</option>
          </select>
        )}

        {manualPath && (
          <button
            type="button"
            className={compact ? 'term-btn shrink-0' : 'btn-ghost shrink-0 self-start'}
            onClick={() => {
              setManualPath(false);
              setWorkspacePath(workspaces.recent[0]?.path ?? workspaces.discovered[0]?.path ?? '');
            }}
            disabled={submitting}
          >
            목록에서 고르기
          </button>
        )}
      </div>

      {workspaceLoadState === 'error' && (
        <p className={`text-[13px] leading-relaxed${compact ? ' w-full' : ''}`} style={{ color: 'var(--warn)' }} role="status">
          프로젝트 목록을 불러오지 못했어요. 폴더 주소를 직접 입력해 주세요.
        </p>
      )}
      {workspaceLoadState === 'loaded' && workspaces.recent.length === 0 && workspaces.discovered.length === 0 && (
        <p className={`text-[13px] leading-relaxed${compact ? ' w-full' : ''}`} style={{ color: 'var(--text-3)' }} role="status">
          프로젝트가 없어요. 만들 폴더 주소를 직접 입력해 주세요.
        </p>
      )}
    </>
  );
}
