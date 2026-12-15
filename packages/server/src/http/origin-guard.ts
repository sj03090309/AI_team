import type { FastifyInstance } from 'fastify';

/**
 * Hostnames that mean "the dashboard on this machine".
 *
 * `*.localhost` is included because that is how the app is actually opened
 * (http://aiteam.localhost:8787) — every label under `.localhost` resolves to
 * the loopback interface without touching DNS, per RFC 6761.
 */
export function isLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** Splits "host:port" / "[::1]:8787" into a bare hostname. */
function hostnameOf(hostHeader: string): string {
  const v = hostHeader.trim();
  if (v.startsWith('[')) return v.slice(0, v.indexOf(']') + 1);
  const colon = v.lastIndexOf(':');
  return colon === -1 ? v : v.slice(0, colon);
}

/**
 * Blocks requests that reach this server through the owner's browser on behalf
 * of some *other* site.
 *
 * The loopback guard (http/loopback.ts) only proves the TCP connection came
 * from this machine — which is exactly what a page on evil.com gets when the
 * owner visits it and it does `fetch('http://localhost:8787/...')`. The socket
 * is 127.0.0.1, so that check passes, and this API can queue a task that runs
 * agent sessions with Bash and file-write access on the owner's machine.
 *
 * JSON bodies happen to be protected already (a cross-origin JSON POST is
 * preflighted, and this server answers no CORS headers, so the browser never
 * sends it). But the endpoints that take NO body — cancel, retry, merge — are
 * "simple requests" by the CORS rules: no preflight, request delivered and
 * executed, only the *response* hidden from the attacker. Firing them blind is
 * enough to merge a PR into someone's default branch or derail an overnight
 * run. Two checks close that:
 *
 * - `Origin`, when present, must be the address the request was sent to. Browsers
 *   always attach it to cross-origin requests, so this rejects every other page's call
 *   while leaving curl and the dashboard itself alone. Its absence is not
 *   suspicious — same-origin GETs often omit it, and a non-browser client is
 *   already covered by the loopback guard.
 * - `Host` must be a localhost name, which is what stops DNS rebinding: an
 *   attacker domain re-pointed at 127.0.0.1 still sends `Host: attacker.com`.
 *
 * - `Sec-Fetch-Site`/`Sec-Fetch-Mode`: a cross-origin `<img src>` or `<script src>`
 *   GET carries no Origin at all, so the check above never sees it. Browsers do
 *   label it, though (and page scripts cannot forge these headers): a request
 *   from another site that is not a top-level navigation is somebody else's page
 *   reading or poking this API. A plain navigation (address bar, a link click)
 *   is let through so the dashboard can still be opened from a link elsewhere.
 *   `same-origin`, `none` and a missing header (curl) pass.
 *
 * Opting into AITEAM_ALLOW_LAN turns this off along with the loopback guard —
 * once the dashboard is deliberately served to other devices, its own origin
 * is no longer a localhost name.
 */
export function registerOriginGuard(app: FastifyInstance): void {
  if (process.env.AITEAM_ALLOW_LAN === '1') return;

  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    if (!host || !isLocalHostname(hostnameOf(host))) {
      request.log.warn({ host, url: request.url }, 'blocked request with non-local Host header');
      return reply.code(403).send({ error: '잘못된 접속 주소예요 (localhost로 열어주세요)' });
    }

    const site = request.headers['sec-fetch-site'];
    if ((site === 'cross-site' || site === 'same-site') && request.headers['sec-fetch-mode'] !== 'navigate') {
      request.log.warn({ site, url: request.url }, 'blocked cross-site subresource request');
      return reply.code(403).send({ error: '다른 사이트에서 온 요청은 처리하지 않아요' });
    }

    // The dashboard is the only page that may call this API, and it calls from
    // the address it was served from. Another local port is another program: a
    // project's preview page, or something a test run left listening.
    const origin = request.headers.origin;
    if (origin) {
      let from: string;
      try {
        from = new URL(origin).host;
      } catch {
        return reply.code(403).send({ error: '허용되지 않은 요청 출처예요' });
      }
      if (from.toLowerCase() !== host.trim().toLowerCase()) {
        request.log.warn({ origin, url: request.url }, 'blocked cross-origin request');
        return reply.code(403).send({ error: '다른 사이트에서 온 요청은 처리하지 않아요' });
      }
    }
  });
}
