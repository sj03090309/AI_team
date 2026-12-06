import type { FastifyInstance } from 'fastify';
import { usageYieldSettingsSchema } from '@aiteam/shared';
import { getUsageYieldSettings, saveUsageYieldSettings } from '../../db/usage-yield.js';
import { usageGateHeldEngines } from '../../scheduler/usage-gate.js';

/**
 * M59 사용량 양보: the owner's hours and threshold. A save takes effect at the
 * next stage boundary (a run waiting in the owner's hours looks again within
 * half a minute); nothing already running is interrupted.
 */
export function registerUsageYieldRoutes(app: FastifyInstance): void {
  app.get('/api/usage-yield', async () => getUsageYieldSettings());

  app.put('/api/usage-yield', async (request, reply) => {
    const parsed = usageYieldSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '설정을 읽지 못했어요' });
    }
    saveUsageYieldSettings(parsed.data);
    // Look again now, so the usage card says the new state straight away.
    usageGateHeldEngines();
    return getUsageYieldSettings();
  });
}
