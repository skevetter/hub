import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { useCountedFakeTimers } from "./fake-timers.js";

afterEach(() => {
  vi.useRealTimers();
});

it("counts the code's own timers until they fire or are cleared", async () => {
  const timerCount = useCountedFakeTimers();
  const cleared = setTimeout(() => undefined, 10);
  setTimeout(() => undefined, 10);
  assert.equal(timerCount(), 2);
  clearTimeout(cleared);
  assert.equal(timerCount(), 1);
  await vi.advanceTimersByTimeAsync(10);
  assert.equal(timerCount(), 0);
});

it("leaves out a timer the in-process database armed", () => {
  const timerCount = useCountedFakeTimers();
  // The helper tells the two apart by the caller's path in the stack.
  const fromDatabase = Object.assign(new Error(), {
    stack: "at __setitimer_js (/repo/node_modules/@electric-sql/pglite/dist/chunk.js:3:1)",
  });
  const real = globalThis.Error;
  vi.stubGlobal("Error", function StubbedError() {
    return fromDatabase;
  });
  setTimeout(() => undefined, 10_000);
  vi.stubGlobal("Error", real);
  assert.equal(vi.getTimerCount(), 1);
  assert.equal(timerCount(), 0);
});
