import { createDemoEngine, type DemoEngine } from './engine';
import { createDemoFetch } from './network';
import { mountBanner } from './banner';
import { createDemoWebSocket } from './socket';

export interface InstalledDemo {
  engine: DemoEngine;
  /** Puts everything back as it was and stops the story. */
  uninstall(): void;
}

/**
 * Turns the dashboard into a self-playing demo: no server needed.
 *
 * - `fetch("/api/...")` is answered from example data kept in memory.
 * - `new WebSocket(".../ws")` becomes a fake socket that replays a scripted
 *   story of the team at work, over and over.
 * - Everything else (fonts, images, other sites) still goes to the real network.
 *
 * Call once, before the app renders.
 */
export async function installDemo(): Promise<InstalledDemo> {
  const g = globalThis as typeof globalThis & { Notification?: unknown };
  const base = new URL(g.location?.href ?? 'http://localhost/');
  const engine = createDemoEngine();
  const originals = new Map<string, PropertyDescriptor | undefined>();

  const replace = (name: string, value: unknown): void => {
    originals.set(name, Object.getOwnPropertyDescriptor(g, name));
    Object.defineProperty(g, name, { value, configurable: true, writable: true });
  };

  const realFetch = typeof g.fetch === 'function' ? g.fetch.bind(g) : undefined;
  replace('fetch', createDemoFetch(engine, { base, passthrough: realFetch, latencyMs: 60 }));
  replace('WebSocket', createDemoWebSocket(engine, base, g.WebSocket));

  // The dashboard asks for permission to send desktop notifications. A demo
  // visitor should not be asked, so it sees notifications as already declined.
  try {
    replace('Notification', { permission: 'denied', requestPermission: () => Promise.resolve('denied') });
  } catch {
    /* some browsers lock this property; the prompt is then the only cost */
  }

  const banner = typeof document !== 'undefined' ? mountBanner(document) : null;

  return {
    engine,
    uninstall() {
      engine.dispose();
      banner?.remove();
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(g, name, descriptor);
        else delete (g as Record<string, unknown>)[name];
      }
      originals.clear();
    },
  };
}
