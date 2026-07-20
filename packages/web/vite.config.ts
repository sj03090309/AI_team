import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API server's port (see server/src/config.ts) — same env var, so a
// single PORT setting stays consistent across both packages.
const SERVER_PORT = Number(process.env.PORT) || 8787;
const SERVER_ORIGIN = `http://localhost:${SERVER_PORT}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT) || 5173,
    proxy: {
      '/api': {
        target: SERVER_ORIGIN,
        changeOrigin: true,
      },
      '/ws': {
        target: SERVER_ORIGIN,
        ws: true,
      },
    },
  },
});
