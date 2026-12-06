/**
 * A tiny timer pool. Every timeout the demo starts goes through one of these,
 * so stopping the demo (the last socket closed, a test finished) is a single
 * `clear()` instead of a hunt for loose timers.
 */
export type Cancel = () => void;

export class Scheduler {
  private handles = new Set<ReturnType<typeof setTimeout>>();

  /** Runs `fn` once after `ms`. Returns a function that cancels it. */
  after(ms: number, fn: () => void): Cancel {
    const handle = setTimeout(() => {
      this.handles.delete(handle);
      fn();
    }, ms);
    this.handles.add(handle);
    return () => {
      clearTimeout(handle);
      this.handles.delete(handle);
    };
  }

  /** Cancels everything that has not fired yet. */
  clear(): void {
    for (const handle of this.handles) clearTimeout(handle);
    this.handles.clear();
  }

  /** How many timers are still waiting — tests use this to prove nothing leaks. */
  get pending(): number {
    return this.handles.size;
  }
}
