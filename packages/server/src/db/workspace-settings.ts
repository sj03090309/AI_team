import { resolve } from 'node:path';
import {
  EMPTY_WORKSPACE_SETTINGS,
  type WorkspaceSettings,
  type WorkspaceSettingsFields,
} from '@aiteam/shared';
import { getDb } from './index.js';

interface SettingsRow {
  workspace_path: string;
  setup_command: string;
  test_command: string;
  rules: string;
  preview_command: string;
  preview_url: string;
  updated_at: string;
}

/** One spelling per folder, so a trailing slash can't split its settings in two. */
function keyOf(workspacePath: string): string {
  return resolve(workspacePath);
}

/** A folder's settings (M56 ⑨) — all empty, updatedAt null, when it never had any. */
export function getWorkspaceSettings(workspacePath: string): WorkspaceSettings {
  const key = keyOf(workspacePath);
  const row = getDb()
    .prepare('SELECT * FROM workspace_settings WHERE workspace_path = ?')
    .get(key) as SettingsRow | undefined;
  if (!row) return { workspacePath: key, ...EMPTY_WORKSPACE_SETTINGS, updatedAt: null };
  return {
    workspacePath: row.workspace_path,
    setupCommand: row.setup_command,
    testCommand: row.test_command,
    rules: row.rules,
    previewCommand: row.preview_command,
    previewUrl: row.preview_url,
    updatedAt: row.updated_at,
  };
}

/** Replaces a folder's settings with `fields` (already validated by the caller). */
export function saveWorkspaceSettings(workspacePath: string, fields: WorkspaceSettingsFields): WorkspaceSettings {
  const key = keyOf(workspacePath);
  getDb()
    .prepare(
      `INSERT INTO workspace_settings
         (workspace_path, setup_command, test_command, rules, preview_command, preview_url, updated_at)
       VALUES (@key, @setupCommand, @testCommand, @rules, @previewCommand, @previewUrl, @updatedAt)
       ON CONFLICT(workspace_path) DO UPDATE SET
         setup_command = excluded.setup_command,
         test_command = excluded.test_command,
         rules = excluded.rules,
         preview_command = excluded.preview_command,
         preview_url = excluded.preview_url,
         updated_at = excluded.updated_at`,
    )
    .run({
      key,
      setupCommand: fields.setupCommand,
      testCommand: fields.testCommand,
      rules: fields.rules,
      previewCommand: fields.previewCommand,
      previewUrl: fields.previewUrl,
      updatedAt: new Date().toISOString(),
    });
  return getWorkspaceSettings(key);
}
