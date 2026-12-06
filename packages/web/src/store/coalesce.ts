/**
 * One refetch for a burst of reasons to refetch (M60).
 *
 * A task finishing sends several socket messages within a few milliseconds
 * (task-updated, task-completed, quota-updated…), and each used to download
 * the whole list again. With this, the first reason fetches at once — the
 * screen still reacts immediately — and every reason that arrives while that
 * request is out, or within `gapMs` of it starting, is folded into a single
 * follow-up fetch. Nothing is dropped: a reason that arrives late always gets
 * a fetch that starts after it.
 */
export interface Coalesced {
  /** Ask for a fetch; cheap to call as often as events arrive. */
  request: () => void;
  /** Drops a scheduled follow-up (tests, teardown). An in-flight fetch still lands. */
  cancel: () => void;
}

export interface CoalesceClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

const realClock: CoalesceClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * `run` receives `superseded()`: true once another request arrived after this
 * fetch started, so its answer is already known to be behind — the caller may
 * skip applying it and let the follow-up fetch speak instead.
 */
export function coalesce(
  run: (superseded: () => boolean) => Promise<unknown>,
  gapMs: () => number,
  clock: CoalesceClock = realClock,
): Coalesced {
  let inFlight = false;
  let dirty = false;
  let timer: unknown = null;
  let lastStart = -Infinity;

  const start = () => {
    timer = null;
    inFlight = true;
    dirty = false;
    lastStart = clock.now();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      inFlight = false;
      if (dirty) request();
    };
    let promise: Promise<unknown>;
    try {
      promise = run(() => dirty);
    } catch {
      done();
      return;
    }
    promise.then(done, done);
  };

  function request(): void {
    if (inFlight) {
      dirty = true;
      return;
    }
    if (timer !== null) return;
    const wait = lastStart + gapMs() - clock.now();
    if (wait <= 0) start();
    else timer = clock.setTimeout(start, wait);
  }

  return {
    request,
    cancel: () => {
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      dirty = false;
    },
  };
}
