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
}: {
  workspacePath: string;
  setWorkspacePath: (path: string) => void;
  workspaces: WorkspaceOptions;
  workspaceLoadState: WorkspaceLoadState;
  manualPath: boolean;
  setManualPath: (manual: boolean) => void;
  submitting: boolean;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="w-full h-label sm:w-auto" htmlFor="workspace-select">
          어느 폴더에 만들까요?
        </label>

        {manualPath ? (
          <input
            id="workspace-select"
            className="field min-w-[180px] flex-1 font-mono text-xs"
            placeholder="폴더 주소를 붙여넣어 주세요 (예: /Users/이름/projects/myapp)"
            value={workspacePath}
            onChange={(e) => setWorkspacePath(e.target.value)}
            disabled={submitting}
            autoFocus
          />
        ) : (
          <select
            id="workspace-select"
            className="field min-w-[180px] flex-1"
            value={workspacePath}
            onChange={(e) => {
              if (e.target.value === MANUAL) {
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
            className="btn-ghost shrink-0"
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
        <p className="text-[12px] leading-relaxed" style={{ color: 'var(--warn)' }} role="status">
          프로젝트 목록을 불러오지 못했어요. 폴더 주소를 직접 입력해 주세요.
        </p>
      )}
      {workspaceLoadState === 'loaded' && workspaces.recent.length === 0 && workspaces.discovered.length === 0 && (
        <p className="text-[12px] leading-relaxed" style={{ color: 'var(--text-3)' }} role="status">
          프로젝트가 없어요. 만들 폴더 주소를 직접 입력해 주세요.
        </p>
      )}
    </>
  );
}
