import type { WebSocket } from 'ws';
import type { WsEvent } from '@aiteam/shared';

/**
 * Tracks connected WebSocket clients and broadcasts pipeline events to all
 * of them. MVP runs exactly one pipeline at a time, so there's no need for
 * per-runId channels — a single flat broadcast is sufficient.
 */
const clients = new Set<WebSocket>();

/** Registers a client socket with the hub and removes it on close/error. */
export function registerClient(socket: WebSocket): void {
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
}

/** Sends a WsEvent as JSON to every currently-open connected client. */
export function broadcast(event: WsEvent): void {
  const payload = JSON.stringify(event);
  for (const client of clients) {
    if (client.readyState === client.OPEN) {
      client.send(payload);
    }
  }
}

/** Number of currently tracked clients (open or not yet closed). Mostly for diagnostics/tests. */
export function clientCount(): number {
  return clients.size;
}
