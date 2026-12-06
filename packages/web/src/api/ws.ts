import { wsEventSchema, type WsEvent } from '@aiteam/shared';

export type WsEventListener = (event: WsEvent) => void;

export interface WsLifecycle {
  /**
   * The socket opened. `reconnected` is true for every open after the first:
   * whatever was sent while it was down is gone (there is no replay), so the
   * caller reads the current state again (M60).
   */
  onOpen?: (reconnected: boolean) => void;
  /** The socket dropped; a reconnect is already scheduled. */
  onClose?: () => void;
}

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15_000;

/**
 * Opens a WebSocket to /ws (proxied to the server in dev, same-origin in
 * prod), parses every message as a shared WsEvent, and forwards valid ones
 * to `onEvent`. Malformed messages are ignored.
 *
 * Reconnects **indefinitely** with a capped exponential backoff — this
 * dashboard is meant to stay open overnight while the runner works through a
 * queue, surviving server restarts (the M8 auto-resume) and network blips.
 * The backoff resets on every successful open.
 *
 * Returns a cleanup function that closes the socket and stops any pending
 * reconnect.
 */
export function connectWs(onEvent: WsEventListener, lifecycle: WsLifecycle = {}): () => void {
  let socket: WebSocket | undefined;
  let closedByCaller = false;
  let opens = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let delay = RECONNECT_MIN_MS;

  function connect(): void {
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    socket = new WebSocket(`${protocol}://${window.location.host}/ws`);

    socket.addEventListener('open', () => {
      delay = RECONNECT_MIN_MS; // healthy connection — reset backoff
      opens += 1;
      lifecycle.onOpen?.(opens > 1);
    });

    socket.addEventListener('message', (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = wsEventSchema.safeParse(raw);
      if (parsed.success) {
        onEvent(parsed.data);
      }
    });

    socket.addEventListener('close', () => {
      if (closedByCaller) return;
      lifecycle.onClose?.();
      reconnectTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    });
  }

  connect();

  return () => {
    closedByCaller = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    socket?.close();
  };
}
