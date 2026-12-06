import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  checkWorkspaceSettings,
  putWorkspaceSettingsBodySchema,
  type WorkspaceSettings,
  type WorkspaceSettingsFields,
  type WorkspaceSettingsView,
} from '@aiteam/shared';
import { getWorkspaceSettings, saveWorkspaceSettings } from '../../db/workspace-settings.js';
import { getFolderHealthSummary } from '../../db/folder-health.js';
import { listTestGateRuns } from '../../db/test-gate.js';
import { capturePath, isSafeRunId, listRunCaptures } from '../../orchestrator/capture.js';
import { agentCanRunTestCommand } from '../../orchestrator/test-gate.js';
import { validateWorkspacePath } from './shared.js';

/**
 * M56 ⑨ 폴더별 준비 설정 and ⑥ 실행 화면 전/후 캡처.
 *
 *   GET /api/workspace-settings?path=…   → WorkspaceSettingsView
 *   PUT /api/workspace-settings          { path, …fields } → WorkspaceSettingsView
 *   GET /api/runs/:id/captures           → { captures: RunCapture[] }
 *   GET /api/runs/:id/captures/:kind.png → the image (kind ∈ before|after)
 *   GET /api/runs/:id/test-gate          → { records: TestGateRecord[] } (M59, oldest first)
 */

function viewOf(settings: WorkspaceSettings): WorkspaceSettingsView {
  const dir = settings.workspacePath;
  const test = settings.testCommand.trim();
  return {
    settings,
    guides: { claudeMd: existsSync(join(dir, 'CLAUDE.md')), agentsMd: existsSync(join(dir, 'AGENTS.md')) },
    // Saved either way — the server runs it with the owner's shell — but the
    // owner should know the agents themselves will be refused (M59).
    testCommandAgentBlocked: test !== '' && !agentCanRunTestCommand(dir, test),
    health: getFolderHealthSummary(dir),
  };
}

export function registerWorkspaceSettingsRoutes(app: FastifyInstance): void {
  app.get('/api/workspace-settings', async (request, reply) => {
    const { path } = request.query as { path?: string };
    if (!path) return reply.code(400).send({ error: '어느 폴더인지 알려 주세요 (path)' });
    const workspaceError = validateWorkspacePath(path);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });
    return viewOf(getWorkspaceSettings(resolve(path)));
  });

  app.put('/api/workspace-settings', async (request, reply) => {
    const parsed = putWorkspaceSettingsBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: '설정 형식이 올바르지 않아요 (글자 수를 확인해 주세요)' });
    }
    const { path, ...changes } = parsed.data;
    const workspaceError = validateWorkspacePath(path);
    if (workspaceError) return reply.code(400).send({ error: workspaceError });

    const current = getWorkspaceSettings(resolve(path));
    const next: WorkspaceSettingsFields = {
      setupCommand: (changes.setupCommand ?? current.setupCommand).trim(),
      testCommand: (changes.testCommand ?? current.testCommand).trim(),
      rules: (changes.rules ?? current.rules).trim(),
      previewCommand: (changes.previewCommand ?? current.previewCommand).trim(),
      previewUrl: (changes.previewUrl ?? current.previewUrl).trim(),
    };
    const errors = checkWorkspaceSettings(next);
    const first = Object.values(errors)[0];
    if (first) return reply.code(400).send({ error: first, fields: errors });

    return viewOf(saveWorkspaceSettings(resolve(path), next));
  });

  app.get('/api/runs/:id/captures', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isSafeRunId(id)) return reply.code(400).send({ error: '잘못된 실행 번호예요' });
    return { captures: listRunCaptures(id) };
  });

  app.get('/api/runs/:id/test-gate', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isSafeRunId(id)) return reply.code(400).send({ error: '잘못된 실행 번호예요' });
    return { records: listTestGateRuns(id) };
  });

  app.get('/api/runs/:id/captures/:file', async (request, reply) => {
    const { id, file } = request.params as { id: string; file: string };
    const match = /^(before|after)\.png$/.exec(file);
    const target = match ? capturePath(id, match[1]) : null;
    if (!target) return reply.code(404).send({ error: '그런 화면 캡처는 없어요' });
    let image: Buffer;
    try {
      image = readFileSync(target);
    } catch {
      return reply.code(404).send({ error: '아직 찍은 화면이 없어요' });
    }
    return reply.type('image/png').header('cache-control', 'no-store').send(image);
  });
}
