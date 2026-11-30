import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { afterDelay, PENDING_CUE_DELAY_MS } from "./pending-delay.js";

afterEach(() => vi.useRealTimers());

describe("afterDelay", () => {
  it("runs once the delay has passed, and not before", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    afterDelay(PENDING_CUE_DELAY_MS, run);
    vi.advanceTimersByTime(PENDING_CUE_DELAY_MS - 1);
    assert.equal(run.mock.calls.length, 0);
    vi.advanceTimersByTime(1);
    assert.equal(run.mock.calls.length, 1);
  });

  it("never runs once cancelled, as when the wait ends first", () => {
    vi.useFakeTimers();
    const run = vi.fn();
    afterDelay(PENDING_CUE_DELAY_MS, run)();
    vi.advanceTimersByTime(PENDING_CUE_DELAY_MS * 2);
    assert.equal(run.mock.calls.length, 0);
  });
});
