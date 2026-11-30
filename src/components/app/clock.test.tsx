import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it, vi } from "vitest";
import { subscribeUntil, useBefore } from "./clock.js";

afterEach(() => vi.useRealTimers());

function Before({ deadline }: { deadline: number }) {
  return <span>{useBefore(deadline) ? "before" : "after"}</span>;
}

describe("clock hooks on the server", () => {
  it("renders the deadline state without a subscription", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:03:30.000Z") });
    const at = Date.now();
    assert.match(renderToStaticMarkup(<Before deadline={at + 1} />), /before/u);
    assert.match(renderToStaticMarkup(<Before deadline={at} />), /after/u);
    assert.match(renderToStaticMarkup(<Before deadline={Number.NaN} />), /after/u);
  });
});

describe("clock", () => {
  it("notifies when the deadline passes and not before", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    subscribeUntil(Date.now() + 5000, notify);
    await vi.advanceTimersByTimeAsync(4999);
    assert.equal(notify.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(notify.mock.calls.length, 1);
  });

  it("stays quiet for a past or invalid deadline", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    subscribeUntil(Date.now() - 1, notify);
    subscribeUntil(Number.NaN, notify);
    await vi.advanceTimersByTimeAsync(60_000);
    assert.equal(notify.mock.calls.length, 0);
  });

  it("waits out a deadline beyond the longest timer delay", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    const days = 30 * 86_400_000;
    subscribeUntil(Date.now() + days, notify);
    await vi.advanceTimersByTimeAsync(days - 1);
    const early = notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(notify.mock.calls.length, early + 1);
    const settled = notify.mock.calls.length;
    await vi.advanceTimersByTimeAsync(days);
    assert.equal(notify.mock.calls.length, settled);
  });

  it("does not re-arm when notify unsubscribes", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const days = 30 * 86_400_000;
    const calls: number[] = [];
    const stop = subscribeUntil(Date.now() + days, () => {
      calls.push(Date.now());
      stop();
    });
    await vi.advanceTimersByTimeAsync(days * 2);
    assert.equal(calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
  });

  it("stops the timer when unsubscribed", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:00.000Z") });
    const notify = vi.fn();
    const stop = subscribeUntil(Date.now() + 5000, notify);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    assert.equal(notify.mock.calls.length, 0);
  });
});
