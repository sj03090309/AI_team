import { useEffect, useState } from 'react';
import { getWorkspaces, type WorkspaceOptions } from '../../api/client';
import { LAST_WORKSPACE_KEY } from './taskQueueModel';

export type WorkspaceLoadState = 'loading' | 'loaded' | 'error';

/**
 * Folder pick-list: previously used paths + git repos found under home, so
 * an absolute path never has to be hunted down and typed by hand.
 */
export function useWorkspaceChoice() {
  const [workspacePath, setWorkspacePath] = useState('');
  const [workspaces, setWorkspaces] = useState<WorkspaceOptions>({ recent: [], discovered: [] });
  const [workspaceLoadState, setWorkspaceLoadState] = useState<WorkspaceLoadState>('loading');
  const [manualPath, setManualPath] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getWorkspaces()
      .then((options) => {
        if (cancelled) return;
        setWorkspaces(options);
        // Default to the last folder used, else the most recent/active one.
        const remembered = localStorage.getItem(LAST_WORKSPACE_KEY);
        const all = [...options.recent, ...options.discovered];
        const preferred = all.find((w) => w.path === remembered) ?? all[0];
        if (preferred) setWorkspacePath((current) => current || preferred.path);
        setWorkspaceLoadState('loaded');
      })
      .catch(() => {
        // Discovery is a convenience — fall back to typing the path.
        if (!cancelled) {
          setWorkspaceLoadState('error');
          setManualPath(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return { workspacePath, setWorkspacePath, workspaces, workspaceLoadState, manualPath, setManualPath };
}
