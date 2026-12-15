import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { config } from './config.js';
import { startBackupSchedule } from './db/backup.js';
import { getDb } from './db/index.js';
import { registerLoopbackGuard } from './http/loopback.js';
import { registerOriginGuard } from './http/origin-guard.js';
import { registerHttpRoutes } from './http/routes.js';
import { registerSecurityHeaders } from './http/security-headers.js';
import { repairDoubleCountedLessons } from './owner/lessons.js';
import { startScheduler } from './scheduler/index.js';
import { hardenDataModes } from './security/file-modes.js';
import { registerClient } from './ws/hub.js';

/**
 * Every line this process prints is read the morning after (`aiteam logs`),
 * with no other context — so each one says when it happened. Without this
 * "[scheduler] paused: …" could have been last night or last month.
 */
function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
for (const level of ['log', 'warn', 'error'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => original(`[${stamp()}]`, ...args);
}

const app = Fastify({
  // Warnings and errors only. At 'info' Fastify logs every request as a line
  // of JSON — the dashboard polls, so that was 7,800 of a real log's 8,800
  // lines, burying the dozen that said what the team actually did.
  logger: { level: 'warn' },
  // Nothing this API accepts is large — the biggest body is a task prompt.
  // The 1MB default is generous enough to be worth tightening on a server
  // that is reachable from the owner's browser.
  bodyLimit: 256 * 1024,
});

await app.register(websocket);

// Registered before the static/route handlers so every response carries them,
// including 404s and the bundle itself.
registerSecurityHeaders(app);

// Production mode: when the web app has been built (pnpm build), serve the
// minified bundle straight from this server — one process, one port, no Vite
// dev server needed for day-to-day use. In dev (no dist) this is a no-op and
// the Vite proxy setup works exactly as before.
const webDist = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');
const serveWeb = existsSync(join(webDist, 'index.html'));
if (serveWeb) {
  // NOTE: `wildcard: false` here was a real bug — it registers a route per
  // file at boot, so after any rebuild the new hashed asset names 404 until
  // the server is restarted. The default wildcard resolves from disk per
  // request. Explicit /api/* routes are more specific, so they still win.
  await app.register(fastifyStatic, { root: webDist });
}

// Before anything else: this API can make the host run code, so it is
// restricted to this machine unless explicitly opened.
registerLoopbackGuard(app);
// ...and being on this machine isn't enough on its own — a page the owner
// visits reaches localhost from 127.0.0.1 too. See http/origin-guard.ts.
registerOriginGuard(app);

app.get('/api/health', async () => {
  // Touch the DB connection so schema.sql is applied on boot.
  getDb();
  return { ok: true };
});

registerHttpRoutes(app);

app.register(async (instance) => {
  instance.get('/ws', { websocket: true }, (socket) => {
    registerClient(socket);
  });
});

app
  // '::' = dual-stack: *.localhost names often resolve to ::1 first (curl,
  // some browsers), and an IPv4-only bind made those connections just fail.
  .listen({ port: config.port, host: '::' })
  .then(() => {
    console.log(
      serveWeb
        ? `켜졌어요 ➜ 나의 AI 개발팀: http://aiteam.localhost:${config.port}/`
        : `API 서버가 켜졌어요 (포트 ${config.port}) — 화면은 Vite 개발 서버에서 열어주세요`,
    );
    // Snapshot the database now that it is open and migrated, then daily.
    // Everything this tool remembers lives in that one file (see db/backup.ts).
    startBackupSchedule();
    // Once the DB and the boot backup exist: make .env and the data folder
    // private to this account (see security/file-modes.ts).
    hardenDataModes(config.dbPath);
    // After the boot backup, so the copy holds the data as it was before.
    const repaired = repairDoubleCountedLessons();
    if (repaired > 0) console.log(`[lessons] 두 번 세어졌던 교훈 ${repaired}건의 반복 횟수를 바로잡았어요`);
    // M8: quota-aware task-queue scheduler — drains the queue, sleeps through
    // Claude Pro rate-limit windows, and auto-resumes (see scheduler/index.ts).
    startScheduler();
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
