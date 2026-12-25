import { vi } from "vitest";

/**
 * Fake timers with a count that leaves out the in-process database's own. PGlite runs Postgres's
 * timeouts on `setTimeout`, and whether a query arms one depends on how fast the machine is, so
 * `vi.getTimerCount()` alone is not a stable way to show that the code under test left none behind.
 */
export function useCountedFakeTimers(
  config?: Parameters<typeof vi.useFakeTimers>[0],
): () => number {
  vi.useFakeTimers(config);
  const databaseTimers = new Set<unknown>();
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  // `vi.useRealTimers()` puts the real functions back over these.
  Object.assign(globalThis, {
    setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) {
      const fromDatabase = new Error().stack?.includes("@electric-sql") === true;
      const timer: ReturnType<typeof set> = set(
        (...args: unknown[]) => {
          databaseTimers.delete(timer);
          callback(...args);
        },
        ms,
        ...rest,
      );
      if (fromDatabase) databaseTimers.add(timer);
      return timer;
    },
    clearTimeout(timer: Parameters<typeof clear>[0]) {
      databaseTimers.delete(timer);
      clear(timer);
    },
  });
  return () => vi.getTimerCount() - databaseTimers.size;
}
