/**
 * M60: "something the scheduler decides on just changed."
 *
 * The scheduler used to look at everything every five seconds whether or not
 * anything had moved. Now it waits for this signal instead — written right
 * where the state is written (the tasks table, an engine's sleep, the usage
 * reading, the owner's 내 몫 남기기 settings), so no route or caller can change
 * the queue without the scheduler hearing about it. A slow poll stays as the
 * fallback for what only the clock changes (see scheduler/index.ts).
 *
 * Lives in db/ with no imports of its own so the db modules can call it
 * without depending on the scheduler.
 */
let listener: (() => void) | null = null;

/** The scheduler registers here when it starts; null when it stops. */
export function onQueueStateChange(fn: (() => void) | null): void {
  listener = fn;
}

export function queueStateChanged(): void {
  listener?.();
}
