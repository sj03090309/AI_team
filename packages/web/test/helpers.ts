/**
 * Test helpers for running browser-side modules under plain Node.
 *
 * Only what the modules under test actually touch is stubbed: `fetch`
 * (routed by URL) and a Web Storage object. No DOM.
 */
import type { Task } from '@aiteam/shared';

export interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

type Route = (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined;

/** JSON response helper. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Replaces global fetch with `route`. Unrouted URLs answer 599 so a missing
 * stub shows up as a failed request instead of a hang. Returns the call log.
 */
export function stubFetch(route: Route): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return (await route(url, init)) ?? new Response('no route', { status: 599 });
  }) as typeof fetch;
  return calls;
}

/** An in-memory Web Storage, installed as `globalThis[name]`. */
export function installStorage(name: 'localStorage' | 'sessionStorage'): Storage {
  const data = new Map<string, string>();
  const storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => void data.delete(k),
    setItem: (k: string, v: string) => void data.set(k, String(v)),
  } as Storage;
  Object.defineProperty(globalThis, name, { value: storage, configurable: true, writable: true });
  return storage;
}

/** Lets queued promise callbacks (fire-and-forget refetches) settle. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

let seq = 0;
export function makeTask(overrides: Partial<Task> = {}): Task {
  seq += 1;
  return {
    id: `t${seq}`,
    title: '',
    prompt: `prompt ${seq}`,
    preset: 'auto',
    workspacePath: '/Users/me/projects/app',
    priority: 0,
    position: seq,
    status: 'pending',
    runId: null,
    parentTaskId: null,
    engine: 'claude',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

/** A deterministic Math.random for the duration of `fn`. */
export function withRandom<T>(values: number[] | (() => number), fn: () => T): T {
  const real = Math.random;
  let i = 0;
  Math.random = typeof values === 'function' ? values : () => values[i++ % values.length];
  try {
    return fn();
  } finally {
    Math.random = real;
  }
}
