import type { FastifyInstance } from 'fastify';
import { isPhoneActionRequest } from './phone-action-path.js';

/** Addresses that mean "this machine". */
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  if (LOOPBACK.has(ip)) return true;
  // The whole 127.0.0.0/8 block is loopback, in v4 and v4-mapped-v6 form.
  return /^(::ffff:)?127\./.test(ip);
}

/**
 * Restricts the entire API to this machine.
 *
 * The server binds `::` so that *.localhost names resolve on both IP stacks,
 * but that also puts it on every LAN interface — and this API can queue a task
 * that makes the host run agent sessions with file-write and Bash access in
 * any git repo under the home directory. Anyone on the same Wi-Fi could do
 * that. Binding narrower isn't enough (one socket can't cover 127.0.0.1 and
 * ::1 both), so the check lives here instead.
 *
 * Set AITEAM_ALLOW_LAN=1 to opt out deliberately — e.g. to open the dashboard
 * on a phone — but understand it hands task-queueing to the whole network.
 */
export function registerLoopbackGuard(app: FastifyInstance): void {
  if (process.env.AITEAM_ALLOW_LAN === '1') {
    app.log.warn(
      'AITEAM_ALLOW_LAN=1 — API가 로컬 네트워크에 열립니다. 같은 네트워크의 기기가 작업을 등록해 이 컴퓨터에서 코드를 실행시킬 수 있어요.',
    );
    return;
  }

  app.addHook('onRequest', async (request, reply) => {
    if (isLoopbackAddress(request.ip)) return;
    // The phone's one-time action button carries its own authority (M56-⑪).
    if (isPhoneActionRequest(request.method, request.url)) return;
    request.log.warn({ ip: request.ip, url: request.url }, 'blocked non-loopback request');
    return reply.code(403).send({
      error: '이 서버는 이 컴퓨터에서만 접속할 수 있어요 (AITEAM_ALLOW_LAN=1로 해제 가능)',
    });
  });
}
