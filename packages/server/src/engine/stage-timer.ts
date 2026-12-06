/**
 * A stage's wall-clock limit (M50) that can be put on hold (M59). While a
 * teammate waits for the owner to answer an ask_owner question the clock
 * stops: waiting for a person is not the stall this limit exists to catch,
 * and a stage that asked twice must not lose ten minutes of its budget to it.
 *
 * Holds nest — two questions asked in one message both have to finish before
 * the clock runs again.
 */
export interface StageTimer {
  /** Stops the clock until the matching resume(). */
  hold(): void;
  resume(): void;
  /** Never fires after this. */
  clear(): void;
}

export function startStageTimer(ms: number, onExpire: () => void, now: () => number = Date.now): StageTimer {
  let remaining = ms;
  let runningSince = now();
  let holds = 0;
  let cleared = false;
  let handle: ReturnType<typeof setTimeout> | undefined;

  const arm = (delay: number) => {
    handle = setTimeout(() => {
      handle = undefined;
      if (!cleared) onExpire();
    }, Math.max(0, delay));
    handle.unref?.();
  };
  arm(ms);

  return {
    hold() {
      if (cleared) return;
      holds += 1;
      if (holds > 1) return;
      clearTimeout(handle);
      handle = undefined;
      remaining -= now() - runningSince;
    },
    resume() {
      if (cleared || holds === 0) return;
      holds -= 1;
      if (holds > 0) return;
      runningSince = now();
      arm(remaining);
    },
    clear() {
      cleared = true;
      clearTimeout(handle);
      handle = undefined;
    },
  };
}
