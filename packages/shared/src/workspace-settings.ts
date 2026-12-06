import { z } from 'zod';
import type { FolderHealthSummary } from './folder-health.js';

/**
 * M56 ⑨ 폴더별 준비 설정 + ⑥ 실행 화면 전/후 캡처 — shared by the server and
 * the dashboard. Every field is owner-entered; an empty string means "not set".
 */

/** Longest command the owner can save (setup / test / preview). One line. */
export const WORKSPACE_COMMAND_MAX = 500;
/** Longest free-text rule block — it rides along in every stage prompt. */
export const WORKSPACE_RULES_MAX = 4000;
/** Longest preview address. */
export const WORKSPACE_URL_MAX = 300;

export const workspaceSettingsFieldsSchema = z.object({
  /** Run in the task's working folder before the first stage of a fresh run (e.g. `pnpm install`). */
  setupCommand: z.string().max(WORKSPACE_COMMAND_MAX),
  /**
   * Told to the engineers, QA and the tech lead (e.g. `pnpm test`), and run by
   * the server itself before and after the code stages (M59 test gate). Empty =
   * found in the folder (package.json / pytest), if there is one.
   */
  testCommand: z.string().max(WORKSPACE_COMMAND_MAX),
  /** Appended to every stage prompt under "이 폴더의 규칙". */
  rules: z.string().max(WORKSPACE_RULES_MAX),
  /** Starts the app for the before/after screenshot (e.g. `pnpm dev --port 5600`). */
  previewCommand: z.string().max(WORKSPACE_COMMAND_MAX),
  /** Where that app answers (e.g. `http://localhost:5600`). Local addresses only. */
  previewUrl: z.string().max(WORKSPACE_URL_MAX),
});
export type WorkspaceSettingsFields = z.infer<typeof workspaceSettingsFieldsSchema>;

/** PUT /api/workspace-settings body: the folder plus any fields to change (missing = keep). */
export const putWorkspaceSettingsBodySchema = workspaceSettingsFieldsSchema.partial().extend({
  path: z.string().min(1),
});
export type PutWorkspaceSettingsBody = z.infer<typeof putWorkspaceSettingsBodySchema>;

export interface WorkspaceSettings extends WorkspaceSettingsFields {
  workspacePath: string;
  /** null = never saved (every field is empty). */
  updatedAt: string | null;
}

/** GET /api/workspace-settings?path=… and PUT /api/workspace-settings both answer with this. */
export interface WorkspaceSettingsView {
  settings: WorkspaceSettings;
  /**
   * Read-only: the folder's guide files. The engines do not load them on their
   * own; the server hands CLAUDE.md (or, without it, AGENTS.md) to every stage
   * as reference text (M59, server orchestrator/context.ts).
   */
  guides: { claudeMd: boolean; agentsMd: boolean };
  /**
   * M59: the saved test command is one the team's agents are not allowed to
   * run themselves (`a && b`, `bun test`, `./scripts/test.sh`…). It is still
   * saved and the server still runs it at the end of a task — the owner is
   * just told the agents cannot.
   */
  testCommandAgentBlocked: boolean;
  /** M59 건강검진: the folder's last idle-time check, null = never checked. */
  health: FolderHealthSummary | null;
}

export const EMPTY_WORKSPACE_SETTINGS: WorkspaceSettingsFields = {
  setupCommand: '',
  testCommand: '',
  rules: '',
  previewCommand: '',
  previewUrl: '',
};

/**
 * A saved command must be one plain line: it is handed to the owner's shell
 * as-is, so a pasted newline or control character would quietly become a
 * second command nobody sees in the one-line box. null = fine (empty is fine).
 */
export function checkWorkspaceCommand(command: string): string | null {
  const value = command.trim();
  if (!value) return null;
  if (value.length > WORKSPACE_COMMAND_MAX) return `명령은 ${WORKSPACE_COMMAND_MAX}자까지 적을 수 있어요`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return '명령은 한 줄로 적어 주세요 (줄바꿈·제어 문자는 안 돼요)';
  return null;
}

const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(?::(\d{1,5}))?(?:[/?#][^\s]*)?$/i;

/**
 * The preview address has to be this computer: the screenshot is of the app
 * the team just changed, and nothing else should be fetched on its behalf.
 */
export function checkPreviewUrl(url: string): string | null {
  const value = url.trim();
  if (!value) return null;
  if (value.length > WORKSPACE_URL_MAX) return `주소는 ${WORKSPACE_URL_MAX}자까지 적을 수 있어요`;
  const m = LOCAL_URL.exec(value);
  if (!m) return '미리보기 주소는 이 컴퓨터 주소여야 해요 (예: http://localhost:5600)';
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (port < 1 || port > 65535) return '포트 번호가 올바르지 않아요 (1~65535)';
  }
  return null;
}

/** Every problem with a full set of fields, as field → message. Empty object = fine to save. */
export function checkWorkspaceSettings(fields: WorkspaceSettingsFields): Partial<Record<keyof WorkspaceSettingsFields, string>> {
  const errors: Partial<Record<keyof WorkspaceSettingsFields, string>> = {};
  for (const key of ['setupCommand', 'testCommand', 'previewCommand'] as const) {
    const err = checkWorkspaceCommand(fields[key]);
    if (err) errors[key] = err;
  }
  const urlErr = checkPreviewUrl(fields.previewUrl);
  if (urlErr) errors.previewUrl = urlErr;
  if (fields.rules.length > WORKSPACE_RULES_MAX) errors.rules = `규칙은 ${WORKSPACE_RULES_MAX}자까지 적을 수 있어요`;
  const hasCmd = fields.previewCommand.trim() !== '';
  const hasUrl = fields.previewUrl.trim() !== '';
  if (hasCmd !== hasUrl && !errors.previewCommand && !errors.previewUrl) {
    errors[hasCmd ? 'previewUrl' : 'previewCommand'] = '화면 캡처는 실행 명령과 주소를 함께 적어야 해요';
  }
  return errors;
}

// --- ⑥ captures ---------------------------------------------------------------

export const CAPTURE_KINDS = ['before', 'after'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

export function isCaptureKind(value: unknown): value is CaptureKind {
  return value === 'before' || value === 'after';
}

/** GET /api/runs/:id/captures → { captures: RunCapture[] } (before first). Image: GET /api/runs/:id/captures/:kind.png */
export interface RunCapture {
  kind: CaptureKind;
  capturedAt: string;
}
