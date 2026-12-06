import type { WsEvent } from '@aiteam/shared';
import { createFixture } from './fixture';
import { LOOP_MS, buildScenario, resetEvents } from './scenario';
import { Scheduler } from './scheduler';
import type { DemoState } from './state';

export type DemoListener = (event: WsEvent) => void;

export interface DemoEngineOptions {
  /** Clock, in ms. Tests pass their own. */
  now?: () => number;
  /** Start replaying the story when the first listener arrives. Off for tests that drive it by hand. */
  autoLoop?: boolean;
  /** How long after a button press its events go out, so the answer to the press arrives first. */
  emitDelayMs?: number;
}

/**
 * The demo "server": the in-memory state, the people listening on the fake
 * WebSocket, and the story that runs while someone is listening.
 *
 * The story only runs while a socket is open. When the last one closes every
 * timer is cancelled and the state goes back to the start, so the next
 * visitor — or React's double mount in development — begins from the top.
 */
export interface DemoEngine {
  /** Current data. Replaced as a whole when the story starts over, so read it fresh each time. */
  state: DemoState;
  readonly scheduler: Scheduler;
  readonly bootAt: number;
  now(): number;
  subscribe(listener: DemoListener): () => void;
  /** Sends events to everyone listening, after the engine's `emitDelayMs` times `slower` (default 1). */
  emit(events: WsEvent[], slower?: number): void;
  /** Stops the story and cancels every timer. */
  dispose(): void;
}

export function createDemoEngine(options: DemoEngineOptions = {}): DemoEngine {
  const now = options.now ?? Date.now;
  const autoLoop = options.autoLoop ?? true;
  const emitDelayMs = options.emitDelayMs ?? 40;
  const scheduler = new Scheduler();
  const listeners = new Set<DemoListener>();
  const bootAt = now();
  const steps = buildScenario();
  let looping = false;

  const deliver = (events: WsEvent[]): void => {
    for (const event of events) for (const listener of [...listeners]) listener(event);
  };

  const scheduleCycle = (): void => {
    for (const step of steps) {
      scheduler.after(step.atMs, () => deliver(step.run({ state: engine.state, now })));
    }
    scheduler.after(LOOP_MS, () => {
      engine.state = createFixture(now(), bootAt);
      deliver(resetEvents(engine.state, now()));
      scheduleCycle();
    });
  };

  const stopLoop = (): void => {
    scheduler.clear();
    looping = false;
    engine.state = createFixture(now(), bootAt);
  };

  const engine: DemoEngine = {
    state: createFixture(bootAt, bootAt),
    scheduler,
    bootAt,
    now,

    subscribe(listener) {
      listeners.add(listener);
      if (autoLoop && !looping) {
        looping = true;
        scheduleCycle();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && looping) stopLoop();
      };
    },

    emit(events, slower = 1) {
      if (events.length === 0 || listeners.size === 0) return;
      const delayMs = emitDelayMs * slower;
      if (delayMs <= 0) deliver(events);
      else scheduler.after(delayMs, () => deliver(events));
    },

    dispose() {
      listeners.clear();
      scheduler.clear();
      looping = false;
    },
  };

  return engine;
}
