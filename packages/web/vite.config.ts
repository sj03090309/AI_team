import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API server's port (see server/src/config.ts) — same env var, so a
// single PORT setting stays consistent across both packages.
const SERVER_PORT = Number(process.env.PORT) || 8787;
const SERVER_ORIGIN = `http://localhost:${SERVER_PORT}`;

/**
 * A friendlier address than raw localhost. macOS (and every major browser)
 * resolves any *.localhost name to the loopback interface per RFC 6761, so
 * http://aiteam.localhost:5173 works with no /etc/hosts entry and no sudo.
 */
const HOSTNAME = 'aiteam.localhost';

/**
 * The app is only ever opened in Chrome, so the real build targets a recent
 * Chrome and skips the syntax down-levelling older engines need. The public
 * demo (VITE_DEMO=1) is seen in whatever browser a visitor has, so it keeps
 * Vite's broad default.
 */
const IS_DEMO = process.env.VITE_DEMO === '1';

export default defineConfig({
  build: IS_DEMO ? {} : { target: 'chrome120' },
  plugins: [
    react(),
    {
      name: 'aiteam-friendly-url',
      configureServer(server) {
        server.httpServer?.once('listening', () => {
          const port = (server.httpServer?.address() as { port: number } | null)?.port;
          setTimeout(() => {
            server.config.logger.info(`\n  \x1b[32m➜\x1b[0m  AI 개발팀:  \x1b[36mhttp://${HOSTNAME}:${port}/\x1b[0m\n`);
          }, 60);
        });
      },
    },
  ],
  server: {
    port: Number(process.env.WEB_PORT) || 5173,
    // The API takes requests from this address only, and project code is kept
    // off this port: moving to the next free one would quietly break both.
    strictPort: true,
    // Loopback only. `host: true` put the dev server on every LAN interface,
    // which matters because Vite's esbuild dev endpoint lets any origin that
    // can reach it read source files. *.localhost resolves to 127.0.0.1, so
    // the friendly hostname still works; allowedHosts just tells Vite to
    // trust that Host header.
    host: '127.0.0.1',
    allowedHosts: [HOSTNAME, 'localhost'],
    proxy: {
      // Host is passed on as the browser sent it: the server only takes a
      // request whose Origin is the address it was sent to.
      '/api': {
        target: SERVER_ORIGIN,
      },
      '/ws': {
        target: SERVER_ORIGIN,
        ws: true,
      },
    },
  },
});
