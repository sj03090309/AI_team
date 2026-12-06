import { handleApi } from './api';
import type { DemoEngine } from './engine';

const API_PREFIX = /^\/api(\/|$)/;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function abortError(): Error {
  return typeof DOMException === 'function'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
}

async function readBody(input: RequestInfo | URL, init: RequestInit | undefined): Promise<unknown> {
  let raw: string | undefined;
  if (typeof init?.body === 'string') raw = init.body;
  else if (init?.body === undefined && typeof Request === 'function' && input instanceof Request) raw = await input.clone().text();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export interface DemoFetchOptions {
  /** The page's address — relative URLs are read against it. */
  base: URL;
  /** The real fetch, used for everything that is not "/api". */
  passthrough: typeof fetch | undefined;
  /** A short wait before answering, so loading states are visible. */
  latencyMs?: number;
}

/**
 * Builds the function that replaces `window.fetch`. Addresses under "/api"
 * on this page's own origin are answered from the demo's memory; anything
 * else goes to the real fetch untouched.
 */
export function createDemoFetch(engine: DemoEngine, options: DemoFetchOptions): typeof fetch {
  const { base, passthrough, latencyMs = 0 } = options;

  return async (input, init) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      if (!passthrough) throw new TypeError('Failed to parse URL');
      return passthrough(input, init);
    }

    if (url.origin !== base.origin || !API_PREFIX.test(url.pathname)) {
      if (!passthrough) throw new TypeError('이 환경에서는 fetch를 쓸 수 없어요');
      return passthrough(input, init);
    }

    const signal = init?.signal ?? (typeof Request === 'function' && input instanceof Request ? input.signal : undefined);
    if (signal?.aborted) throw abortError();

    const method = init?.method ?? (typeof Request === 'function' && input instanceof Request ? input.method : 'GET');
    const body = await readBody(input, init);
    const reply = handleApi(engine, {
      method,
      path: url.pathname.replace(/^\/api/, '') || '/',
      query: url.searchParams,
      body,
    });

    if (latencyMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
      if (signal?.aborted) throw abortError();
    }
    return jsonResponse(reply.status, reply.body);
  };
}
