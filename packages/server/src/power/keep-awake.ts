import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Keeps the Mac from idle-sleeping while there is work to do (M50).
 *
 * The whole product is "use the window while I sleep", and an idle Mac falls
 * asleep long before the night is over — most cruelly during a rate-limit
 * wait: the scheduler sets a five-hour timer, the machine sleeps an hour in,
 * and the timer only fires when someone opens the lid in the morning. The
 * README used to ask the owner to run `sudo pmset -b disablesleep 1` by hand,
 * which nobody remembers to undo.
 *
 * `caffeinate` is macOS's own tool for exactly this: `-i` blocks idle sleep,
 * `-s` blocks system sleep while on AC power, and `-w <pid>` ties it to this
 * server so it can never outlive us. The display still sleeps. Held only while
 * real work exists (running, queued, or waiting out a rate limit) — never for
 * optional idle study — and released the moment the queue is empty.
 *
 * What it can't do: a closed lid on battery still sleeps. That's the README's
 * job to say.
 */

type Spawner = (cmd: string, args: string[]) => ChildProcess;

let child: ChildProcess | null = null;
let spawner: Spawner = (cmd, args) => spawn(cmd, args, { stdio: 'ignore' });
let unavailable = false;

function enabled(): boolean {
  return process.platform === 'darwin' && process.env.AITEAM_KEEP_AWAKE !== '0' && !unavailable;
}

/** Whether the assertion is currently held. */
export function isKeepingAwake(): boolean {
  return child != null;
}

/** Idempotent: call as often as you like with the current answer to "is there work?". */
export function setKeepAwake(on: boolean): void {
  if (on && !child && enabled()) {
    const proc = spawner('caffeinate', ['-i', '-s', '-w', String(process.pid)]);
    child = proc;
    proc.on('error', () => {
      // No caffeinate on this machine — say so once and stop trying.
      unavailable = true;
      if (child === proc) child = null;
      console.warn('[power] caffeinate를 실행할 수 없어 잠자기 방지를 끕니다');
    });
    proc.on('exit', () => {
      if (child === proc) child = null;
    });
    console.log('[power] 남은 작업이 있어 맥이 잠들지 않게 붙잡았어요');
  } else if (!on && child) {
    const proc = child;
    child = null;
    proc.kill();
    console.log('[power] 할 일이 끝나 잠자기 방지를 풀었어요');
  }
}

/** Test-only: swap the process launcher and reset state. */
export function setSpawnerForTests(fn: Spawner | null): void {
  if (child) child.kill();
  child = null;
  unavailable = false;
  spawner = fn ?? ((cmd, args) => spawn(cmd, args, { stdio: 'ignore' }));
}
