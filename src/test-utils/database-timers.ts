import { vi } from "vitest";

// Postgres inside PGlite arms timers of its own on `setTimeout`, such as the one that reports table
// statistics, and whether it does depends on how fast the machine is. A fake clock must never see
// them: tests assert exact timer counts, and advancing the clock would run Postgres code. They
// arrive by several routes (queries, startup, and the callbacks of earlier timers), so the fake
// functions themselves hand every call from PGlite to the real ones.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function calledByDatabase(): boolean {
  return new Error("timer caller").stack?.includes("@electric-sql") === true;
}

function keepDatabaseTimersReal(): void {
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeClearTimeout = globalThis.clearTimeout;
  const setTimer = (callback: () => void, ms?: number, ...rest: unknown[]) =>
    (calledByDatabase() ? realSetTimeout : fakeSetTimeout)(callback, ms, ...rest);
  const clearTimer = (timer?: Parameters<typeof clearTimeout>[0]) =>
    (calledByDatabase() ? realClearTimeout : fakeClearTimeout)(timer);
  // The fakes carry a `clock` property, which marks them as fake. `vi.useRealTimers()` puts the
  // real functions back over these.
  Object.assign(globalThis, {
    setTimeout: Object.assign(setTimer, fakeSetTimeout),
    clearTimeout: Object.assign(clearTimer, fakeClearTimeout),
  });
}

// Setup files run again for every test file, while `vi` is shared by the whole worker.
declare global {
  var hubFakeTimersWrapped: boolean | undefined;
}

if (globalThis.hubFakeTimersWrapped !== true) {
  globalThis.hubFakeTimersWrapped = true;
  const useFakeTimers = vi.useFakeTimers.bind(vi);
  vi.useFakeTimers = (config) => {
    const utilities = useFakeTimers(config);
    keepDatabaseTimersReal();
    return utilities;
  };
}
