/** Reads take milliseconds and pauses a second at most, so this long means something is stuck. */
export const SLOW_WAIT_MS = 5_000;

/** One wait of the poll loop which took far longer than it should have. */
export interface SlowWait {
  waitingFor: "pause" | "screen read" | "terminal list";
  durationMs: number;
}

export type TimedWait = <T>(
  waitingFor: SlowWait["waitingFor"],
  wait: () => Promise<T>,
) => Promise<T>;

/** Runs a wait and tells `onSlowWait` about it if it was slow. */
export function timedWaits(
  now: () => number,
  onSlowWait: ((wait: SlowWait) => void) | undefined,
): TimedWait {
  return async (waitingFor, wait) => {
    const startedAt = now();
    try {
      return await wait();
    } finally {
      const durationMs = now() - startedAt;
      if (durationMs >= SLOW_WAIT_MS) onSlowWait?.({ waitingFor, durationMs });
    }
  };
}
