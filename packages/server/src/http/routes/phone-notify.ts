import { networkInterfaces } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { phoneNotifySettingsSchema, type PhoneNotifyInfo, type TaskStatus } from '@aiteam/shared';
import { config } from '../../config.js';
import { consumePhoneActionToken, getPhoneNotifySettings, savePhoneNotifySettings } from '../../db/phone-notify.js';
import { getTask } from '../../db/tasks.js';
import { phoneSendingDisabled, sendTestPush } from '../../notify/phone.js';
import { PHONE_ACT_TOKEN_PATTERN } from '../phone-action-path.js';

/**
 * M56-⑪ 휴대폰 알림: settings for the ntfy push, a test push, and the endpoint
 * behind the push's action buttons.
 */

/** Same set as tasks.ts RETRYABLE_TASK_STATUSES — the retry route re-checks it anyway. */
const RETRYABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['failed', 'cancelled', 'needs-review']);

/** This Mac's IPv4 addresses as dashboard URLs, LAN and Tailscale (100.x) alike. */
function suggestedDashboardUrls(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.family !== 'IPv4' || addr.internal || addr.address.startsWith('169.254.')) continue;
      out.push(`http://${addr.address}:${config.port}`);
    }
  }
  return [...new Set(out)].slice(0, 4);
}

function info(): PhoneNotifyInfo {
  return {
    settings: getPhoneNotifySettings(),
    sendingDisabled: phoneSendingDisabled(),
    lanOpen: process.env.AITEAM_ALLOW_LAN === '1',
    suggestedDashboardUrls: suggestedDashboardUrls(),
  };
}

export function registerPhoneNotifyRoutes(app: FastifyInstance): void {
  app.get('/api/phone-notify', async () => info());

  app.put('/api/phone-notify', async (request, reply) => {
    const parsed = phoneNotifySettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '설정을 읽지 못했어요' });
    }
    savePhoneNotifySettings(parsed.data);
    return info();
  });

  app.post('/api/phone-notify/test', async () => sendTestPush());

  /**
   * The phone button. Reachable from the LAN without AITEAM_ALLOW_LAN (see
   * http/phone-action-path.ts), so it says as little as possible and does
   * only what its token was minted for — through the dashboard's own route,
   * so every check that route makes still applies.
   */
  app.post('/api/phone/act/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    reply.type('text/plain; charset=utf-8');
    if (!PHONE_ACT_TOKEN_PATTERN.test(token)) return reply.code(404).send('쓸 수 없는 버튼이에요 — 대시보드에서 확인해 주세요');

    const spent = consumePhoneActionToken(token);
    if (!spent.ok) {
      if (spent.reason === 'used') return reply.code(410).send('이미 누른 버튼이에요');
      if (spent.reason === 'expired') return reply.code(410).send('버튼 기한(24시간)이 지났어요 — 대시보드에서 해 주세요');
      return reply.code(404).send('쓸 수 없는 버튼이에요 — 대시보드에서 확인해 주세요');
    }

    const task = getTask(spent.taskId);
    if (!task) return reply.code(404).send('그 작업이 목록에서 사라졌어요');

    if (spent.action === 'approve-plan' && task.holdReason !== 'plan-approval') {
      return reply.code(409).send('이미 승인됐거나 계획 확인을 기다리는 일이 아니에요');
    }
    if (spent.action === 'retry' && !RETRYABLE.has(task.status)) {
      return reply.code(409).send('지금은 다시 시도할 수 있는 상태가 아니에요 — 대시보드에서 확인해 주세요');
    }

    const res = await app.inject({
      method: 'POST',
      url: `/api/tasks/${encodeURIComponent(task.id)}/${spent.action}`,
      headers: { host: 'localhost' },
      payload: {},
    });
    if (res.statusCode >= 400) {
      let error = '';
      try {
        error = (res.json() as { error?: string }).error ?? '';
      } catch {
        // not JSON — fall back to the generic text
      }
      return reply.code(res.statusCode === 409 ? 409 : 400).send(error || '하지 못했어요 — 대시보드에서 확인해 주세요');
    }
    return spent.action === 'approve-plan' ? '계획을 승인했어요 — 이어서 진행할게요 ✅' : '다시 시도할게요 — 끝난 단계는 건너뛰어요 🔁';
  });
}
