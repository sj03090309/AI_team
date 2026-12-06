import type { WsEvent } from '@aiteam/shared';
import type { DemoEngine } from './engine';

type Handler = ((this: DemoSocket, ev: Event) => unknown) | null;

/**
 * A stand-in for a browser WebSocket that is wired to the demo engine instead
 * of a network connection. It opens a moment after it is created (like the
 * real thing), then hands the dashboard every event the engine produces as a
 * JSON text message.
 */
export class DemoSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 0;
  readonly url: string;
  readonly protocol = '';
  readonly extensions = '';
  bufferedAmount = 0;
  binaryType: BinaryType = 'blob';
  onopen: Handler = null;
  onmessage: Handler = null;
  onerror: Handler = null;
  onclose: Handler = null;

  private unsubscribe: (() => void) | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(url: string, private readonly engine: DemoEngine) {
    super();
    this.url = url;
    this.openTimer = setTimeout(() => this.open(), 30);
  }

  /** The dashboard never sends anything over this socket; accept and ignore. */
  send(): void {}

  close(): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    if (this.openTimer) clearTimeout(this.openTimer);
    this.openTimer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    queueMicrotask(() => {
      this.readyState = 3;
      this.fire(typeof CloseEvent === 'function' ? new CloseEvent('close', { code: 1000, wasClean: true }) : new Event('close'));
    });
  }

  private open(): void {
    this.openTimer = null;
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.fire(new Event('open'));
    this.unsubscribe = this.engine.subscribe((event) => this.deliver(event));
  }

  private deliver(event: WsEvent): void {
    if (this.readyState !== 1) return;
    this.fire(new MessageEvent('message', { data: JSON.stringify(event) }));
  }

  private fire(event: Event): void {
    this.dispatchEvent(event);
    const handler = (this as unknown as Record<string, Handler>)[`on${event.type}`];
    handler?.call(this, event);
  }
}

/**
 * True for the dashboard's own socket address: "/ws" on the page's host.
 *
 * The raw text is checked first because a page opened straight from a file
 * has an empty host, and the address the dashboard then builds ("ws:///ws")
 * would be re-read by `URL` as host "ws".
 */
export function isDemoSocketUrl(url: string | URL, base: URL): boolean {
  const raw = String(url);
  const direct = /^wss?:\/\/([^/?#]*)\/ws(?:[?#].*)?$/.exec(raw);
  if (direct) return direct[1] === base.host;
  try {
    const target = new URL(raw, base);
    return target.host === base.host && target.pathname === '/ws';
  } catch {
    return false;
  }
}

/**
 * Builds the constructor that replaces `window.WebSocket`: the dashboard's own
 * "/ws" address gets the fake socket; any other address gets the real one.
 */
export function createDemoWebSocket(
  engine: DemoEngine,
  base: URL,
  RealWebSocket: typeof WebSocket | undefined,
): typeof WebSocket {
  function DemoWebSocket(url: string | URL, protocols?: string | string[]): unknown {
    if (isDemoSocketUrl(url, base)) return new DemoSocket(String(url), engine);
    if (!RealWebSocket) throw new TypeError('이 환경에서는 WebSocket을 쓸 수 없어요');
    return new RealWebSocket(url, protocols);
  }
  Object.assign(DemoWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  DemoWebSocket.prototype = DemoSocket.prototype;
  return DemoWebSocket as unknown as typeof WebSocket;
}
