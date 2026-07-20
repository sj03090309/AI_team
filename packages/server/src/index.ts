import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { config } from './config.js';
import { getDb } from './db/index.js';
import { registerHttpRoutes } from './http/routes.js';
import { startScheduler } from './scheduler/index.js';
import { registerClient } from './ws/hub.js';

const app = Fastify({ logger: true });

await app.register(websocket);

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
  .listen({ port: config.port, host: '0.0.0.0' })
  .then(() => {
    // M8: quota-aware task-queue scheduler — drains the queue, sleeps through
    // Claude Pro rate-limit windows, and auto-resumes (see scheduler/index.ts).
    startScheduler();
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
