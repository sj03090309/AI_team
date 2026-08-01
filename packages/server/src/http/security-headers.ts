import type { FastifyInstance } from 'fastify';

/**
 * Content-Security-Policy for the dashboard.
 *
 * The bundle is entirely self-hosted (Vite emits one JS + one CSS file next to
 * index.html), so everything can be locked to 'self' with no CDN escape
 * hatches. Two deliberate loosenings:
 *
 * - `style-src` allows inline styles: the components style themselves through
 *   React `style={{...}}` props against the design tokens, which the browser
 *   applies as inline style attributes.
 * - `img-src` allows `data:` for the inline SVG chevron on select elements
 *   (see index.css) — the pixel office is drawn as real SVG elements, not
 *   images, so nothing else needs it.
 *
 * `connect-src` covers the WebSocket the dashboard opens back to this same
 * server. No 'unsafe-eval', no remote origins anywhere.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "form-action 'self'",
  "base-uri 'self'",
  // Nothing here should ever be framed — see X-Frame-Options below.
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/**
 * Response headers applied to everything this server serves.
 *
 * The dashboard can queue work that runs code on this machine, so the two that
 * matter most are the framing controls: without them any page the owner visits
 * could load the dashboard in a hidden iframe and clickjack the real buttons
 * (한 번 클릭이 '결과물 삭제'가 될 수 있음). `frame-ancestors` is the modern
 * rule and X-Frame-Options is kept alongside it for older engines.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    // Local paths and task names show up in URLs; never leak them onward.
    reply.header('Referrer-Policy', 'no-referrer');
    // This is a local tool — no reason for a page here to reach for hardware.
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

    // Vite fingerprints every asset it emits (index-<hash>.js), so those are
    // safe to keep forever — a rebuild changes the name, not the contents at a
    // name. Everything else is either live queue state or the HTML entry point
    // that points at the current hashes, and must never be served stale.
    if (request.url.startsWith('/assets/')) {
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });
}
